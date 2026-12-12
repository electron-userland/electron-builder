import {
  Arch,
  assertCopiedSymlinksContained,
  AsyncTaskManager,
  ExternalLinkPolicy,
  FileCopier,
  FileTransformer,
  InvalidConfigurationError,
  isEmptyOrSpaces,
  isPathWithin,
  Link,
  log,
  MAX_FILE_REQUESTS,
  rebaseCopiedSymlinkTarget,
  statOrNull,
  walk,
  WriteContainment,
} from "builder-util"
import { DEFAULT_IGNORED_PRODUCTION_DEPENDENCIES } from "../configuration.js"
import { Stats } from "fs"
import fsExtra from "fs-extra"
import { readlink } from "fs/promises"
import * as path from "path"
import asyncPool from "tiny-async-pool"
import { isLibOrExe } from "../asar/unpackDetector.js"
import { Platform } from "../core.js"
import { FileMatcher, resolveExcludedExtensions } from "../fileMatcher.js"
import { getCollectorByPackageManager, PM } from "../node-module-collector/index.js"
import {
  DEPENDENCY_NAMES_DOCS_URL,
  DEPENDENCY_NAMES_MIGRATION_URL,
  ERR_INVALID_DEPENDENCY_NAME,
  LogMessageByKey,
  logMessageLevelByKey,
  ModuleManager,
} from "../node-module-collector/moduleManager.js"
import { Packager } from "../packager.js"
import { PlatformPackager } from "../platformPackager.js"
import { AppFileWalker } from "./AppFileWalker.js"
import { NodeModuleCopyHelper } from "./NodeModuleCopyHelper.js"
import { NodeModuleInfo } from "../node-module-collector/types.js"
import { PlatformSpecificBuildOptions } from "../options/PlatformSpecificBuildOptions.js"
import { archToNodeCpu } from "./archCompatibility.js"
import { assertSourceFileInTrustedRoots } from "./trustedSourceRoots.js"
import { BUILD_CHANGES_URL } from "./config/legacyOptions.js"

export function getDestinationPath(file: string, fileSet: ResolvedFileSet) {
  if (file === fileSet.src) {
    return fileSet.destination
  }

  const src = fileSet.src
  const dest = fileSet.destination
  // get node_modules path relative to src and then append to dest
  if (file.startsWith(src + path.sep)) {
    return path.join(dest, path.relative(src, file))
  }
  return dest
}

export interface CopyAppFilesOptions {
  /** Every file, directory and symlink is written inside it, checked by its real path: the resources directory of the app. */
  readonly containmentRoot: string
  /** The real paths files may be copied from, see `getTrustedSourceRoots`. Each file is checked when given. */
  readonly trustedSourceRoots?: ReadonlyArray<string> | null
  /** The `fileOptions.allowExternalLinks` build option: allows a file outside the trusted source roots, or a kept symlink that leaves the containment root. */
  readonly externalLinks?: ExternalLinkPolicy | null
}

/**
 * Copies the files of the app when they are not packed into an asar archive. Like the asar packer, it refuses a file whose real path is
 * outside the trusted source roots, writes only inside the containment root, checked by real path, and recreates a symlink only when it
 * stays inside the containment root.
 */
export async function copyAppFiles(fileSet: ResolvedFileSet, packager: Pick<Packager, "cancellationToken">, transformer: FileTransformer, options?: CopyAppFilesOptions | null) {
  const metadata = fileSet.metadata
  // search auto unpacked dir
  const taskManager = new AsyncTaskManager(packager.cancellationToken)
  const containment = new WriteContainment(options?.containmentRoot ?? fileSet.destination, "app file")
  const trustedSourceRoots = options?.trustedSourceRoots

  const fileCopier = new FileCopier(file => {
    return !isLibOrExe(file)
  }, transformer)
  const links: Array<Link & { source: string }> = []
  for (let i = 0, n = fileSet.files.length; i < n; i++) {
    const sourceFile = fileSet.files[i]
    const stat = metadata.get(sourceFile)
    if (stat == null) {
      // dir
      continue
    }

    if (trustedSourceRoots != null) {
      await assertSourceFileInTrustedRoots(sourceFile, trustedSourceRoots, options?.externalLinks)
    }

    const destinationFile = getDestinationPath(sourceFile, fileSet)
    if (stat.isSymbolicLink()) {
      links.push({ file: destinationFile, link: rebaseCopiedSymlinkTarget(fileSet.src, sourceFile, await readlink(sourceFile)), source: sourceFile })
      continue
    }

    // creates the directory once, checked by its real path, and removes a symlink planted at the destination
    await containment.prepareFile(destinationFile)

    taskManager.addTask(fileCopier.copy(sourceFile, destinationFile, stat))
    if (taskManager.tasks.length > MAX_FILE_REQUESTS) {
      await taskManager.awaitTasks()
    }
  }

  if (taskManager.tasks.length > 0) {
    await taskManager.awaitTasks()
  }

  await asyncPool(MAX_FILE_REQUESTS, links, async it => {
    await containment.prepareFile(it.file)
    await fsExtra.ensureSymlink(it.link, it.file)
  })
  // the walker follows a symlink that leaves the app directory and copies what it points to, so a symlink kept as it is has to stay inside
  await assertCopiedSymlinksContained(containment, links, [], "app file", options?.externalLinks)
}

// os path separator is used
export interface ResolvedFileSet {
  src: string
  destination: string

  files: Array<string>
  metadata: Map<string, Stats>
  transformedFiles?: Map<number, string | Buffer> | null
}

// used only for ASAR, if no asar, file transformed on the fly
export async function transformFiles(transformer: FileTransformer, fileSet: ResolvedFileSet): Promise<void> {
  if (transformer == null) {
    return
  }

  let transformedFiles = fileSet.transformedFiles
  if (fileSet.transformedFiles == null) {
    transformedFiles = new Map()
    fileSet.transformedFiles = transformedFiles
  }

  const metadata = fileSet.metadata
  const filesPromise = fileSet.files.map(async (it, index) => {
    const fileStat = metadata.get(it)
    if (fileStat == null || !fileStat.isFile()) {
      return
    }

    const transformedValue = transformer(it)
    if (transformedValue == null) {
      return
    }

    if (typeof transformedValue === "object" && "then" in transformedValue) {
      return (transformedValue as Promise<any>).then(it => {
        if (it != null) {
          transformedFiles!.set(index, it)
        }
        return
      })
    }
    transformedFiles!.set(index, transformedValue as string | Buffer)
    return
  })
  // `asyncPool` doesn't provide `index` in it's handler, so we `map` first before using it
  await asyncPool(MAX_FILE_REQUESTS, filesPromise, promise => promise)
}

export async function computeFileSets(matchers: Array<FileMatcher>, transformer: FileTransformer | null, platformPackager: PlatformPackager<any>): Promise<Array<ResolvedFileSet>> {
  const fileSets: Array<ResolvedFileSet> = []

  for (const matcher of matchers) {
    const fileWalker = new AppFileWalker(matcher, platformPackager)

    const fromStat = await statOrNull(matcher.from)
    if (fromStat == null) {
      log.debug({ directory: matcher.from, reason: "doesn't exist" }, `skipped copying`)
      continue
    }

    const files = await walk(matcher.from, fileWalker.filter, fileWalker)
    const metadata = fileWalker.metadata
    fileSets.push(validateFileSet({ src: matcher.from, files, metadata, destination: matcher.to }))
  }

  return fileSets
}

function getNodeModuleExcludedExts(platformPackager: PlatformPackager<any>, platformSpecificBuildOptions: PlatformSpecificBuildOptions) {
  // do not exclude *.h files (https://github.com/electron-userland/electron-builder/issues/2852)
  const result = resolveExcludedExtensions(platformPackager.config, platformSpecificBuildOptions).map(it => `.${it}`)
  if (platformPackager.platform !== Platform.WINDOWS) {
    // https://github.com/electron-userland/electron-builder/issues/1738
    result.push(".dll")
    result.push(".exe")
  }
  return result
}

function validateFileSet(fileSet: ResolvedFileSet): ResolvedFileSet {
  if (fileSet.src == null || fileSet.src.length === 0) {
    throw new Error("fileset src is empty")
  }
  return fileSet
}

/** @internal */
export async function computeNodeModuleFileSets(
  platformPackager: PlatformPackager<any>,
  platformSpecificBuildOptions: PlatformSpecificBuildOptions,
  mainMatcher: FileMatcher,
  arch: Arch,
  applyArchFilter = true
): Promise<Array<ResolvedFileSet>> {
  const deps = await collectNodeModulesWithLogging(platformPackager, applyArchFilter ? arch : null)

  // the options this pack uses for the app files too (e.g. mac → mas → masDev cascaded), not always the platform section's own
  const nodeModuleExcludedExts = getNodeModuleExcludedExts(platformPackager, platformSpecificBuildOptions)
  // serial execution because copyNodeModules is concurrent and so, no need to increase queue/pressure
  const result = new Array<ResolvedFileSet>()
  let index = 0
  const NODE_MODULES = "node_modules"

  // nodeModulesDir: the node_modules folder of the package that depends on `dep` (the app's for a direct or hoisted dependency)
  const collectNodeModules = async (dep: NodeModuleInfo, nodeModulesDir: string) => {
    // Ignore excluded dependencies.
    if (dep.excluded) {
      return
    }

    const destination = path.join(nodeModulesDir, dep.name)
    if (!isPathWithin(nodeModulesDir, destination) || path.relative(nodeModulesDir, destination) === "") {
      throw new InvalidConfigurationError(
        `refusing to copy the dependency ${JSON.stringify(dep.name)} from "${log.filePath(dep.dir)}" to "${log.filePath(destination)}": ` +
          `a dependency is copied to a folder inside the node_modules folder of the package that depends on it, "${log.filePath(nodeModulesDir)}". See ${DEPENDENCY_NAMES_DOCS_URL} and ${DEPENDENCY_NAMES_MIGRATION_URL}`
      )
    }

    const source = dep.dir
    const matcher = new FileMatcher(source, destination, mainMatcher.macroExpander, mainMatcher.patterns)
    const copier = new NodeModuleCopyHelper(matcher, platformPackager)
    const files = await copier.collectNodeModules(dep, nodeModuleExcludedExts, path.relative(mainMatcher.to, destination))
    result[index++] = validateFileSet({ src: source, destination, files, metadata: copier.metadata })

    log.debug({ dep: dep.name, from: log.filePath(source), to: log.filePath(destination), filesCount: files.length }, "identified module")

    if (dep.dependencies) {
      for (const c of dep.dependencies) {
        await collectNodeModules(c, path.join(destination, NODE_MODULES))
      }
    }
  }

  for (const dep of deps) {
    await collectNodeModules(dep, path.join(mainMatcher.to, NODE_MODULES))
  }
  return result
}

type CollectedNodeModules = { nodeModules: NodeModuleInfo[]; logSummary: ModuleManager["logSummary"] }

/** Runs a single package-manager collector against a single directory. */
type CollectorRunner = (pm: PM, dir: string) => Promise<CollectedNodeModules>

// `workspace:`/`file:`/`link:`/`portal:` dependencies are symlinked into place rather than
// installed as standalone, hoistable packages, so they may legitimately be absent from a
// collected tree and cannot be used to validate it.
const LOCAL_DEPENDENCY_SPEC = /^(?:workspace|file|link|portal):/

// Log-summary buckets in which a collector reports a declared dependency it deliberately or
// unavoidably left out of the collected tree. A direct dependency recorded in one of these is
// accounted for even though it is absent from the top level of an otherwise correct collection.
const ACCOUNTED_ABSENT_DEPENDENCY_KEYS: ReadonlyArray<LogMessageByKey> = [
  // dropped by the target arch/platform filter (`archFilter`, package.json `cpu`/`os`)
  LogMessageByKey.PKG_INCOMPATIBLE_PLATFORM,
  // not installed / not resolvable on disk — whether that is fatal is decided afterwards by
  // `allowMissingDependencies` (see enforceAllowMissingDependencies), not by collection matching
  LogMessageByKey.PKG_NOT_FOUND,
  LogMessageByKey.PKG_NOT_ON_DISK,
  LogMessageByKey.PKG_OPTIONAL_NOT_INSTALLED,
  LogMessageByKey.PKG_OPTIONAL_PLATFORM_NOT_INSTALLED,
  // excluded via `ignoredProductionDependencies` (such modules normally stay in the tree flagged
  // `excluded`, so this only matters if a collector ever drops them instead)
  LogMessageByKey.PKG_EXCLUDED_IGNORED,
  // a dependency that resolves to the package itself is skipped rather than collected
  LogMessageByKey.PKG_SELF_REF,
]

/**
 * Determines whether a collected module tree actually describes the package being built.
 *
 * A package-manager `list` invocation can resolve to the wrong project root — most notably when
 * electron-builder is run from a workspace sub-package whose dependencies are hoisted to the
 * workspace root (#9945) — or a collector can resolve the root node to the wrong package (e.g. an
 * app named like one of its own dependencies, #10277). In both cases the collector returns a
 * non-empty but wrong tree. Accepting it would suppress the manual-traversal fallback that resolves
 * the correct modules, so we need to tell a matching collection from a mismatched one.
 *
 * Only the package's declared external (registry-installed, non-`workspace:`/`file:`/`link:`/`portal:`)
 * production `dependencies` are checked; they are always placed at the top level of a correct
 * collection. A collection matches when:
 * - at least one of them is present at the top level, and
 * - every one of them is either present at the top level (including modules flagged `excluded` by
 *   `ignoredProductionDependencies`) or reported in the collection's own `logSummary` as
 *   legitimately absent: dropped by the arch/platform filter, missing on disk (enforced later by
 *   `allowMissingDependencies`), a missing optional/platform-specific package, excluded as ignored,
 *   or a self-reference.
 *
 * When the package declares no external production dependencies there is nothing to validate
 * against, so any non-empty collection is accepted.
 */
export function collectionMatchesAppDependencies(
  nodeModules: NodeModuleInfo[],
  dependencies: Record<string, string> | undefined,
  logSummary?: ModuleManager["logSummary"]
): boolean {
  const requiredExternalDeps = Object.entries(dependencies ?? {})
    .filter(([, spec]) => !LOCAL_DEPENDENCY_SPEC.test(spec))
    .map(([name]) => name)
  if (requiredExternalDeps.length === 0) {
    return true
  }
  const collected = new Set(nodeModules.map(it => it.name))
  if (!requiredExternalDeps.some(name => collected.has(name))) {
    return false
  }
  const accountedAbsent = new Set(ACCOUNTED_ABSENT_DEPENDENCY_KEYS.flatMap(key => logSummary?.[key] ?? []).map(dependencyNameFromSummaryId))
  return requiredExternalDeps.every(name => collected.has(name) || accountedAbsent.has(name))
}

/**
 * Walks the candidate (package-manager, directory) combinations and returns the first collection
 * that both contains modules and matches the package being built (see
 * {@link collectionMatchesAppDependencies}). A non-empty collection that does NOT match — e.g. a
 * workspace-root tree returned for a sub-package — is retained only as a last-resort fallback so a
 * later approach (notably {@link PM.TRAVERSAL}) can supply the correct modules.
 *
 * An approach that throws (e.g. the package manager exited without producing its dependency tree,
 * issue #10208) is logged as a warning and skipped so the remaining approaches run. An invalid
 * dependency name (see {@link assertValidDependencyName}) is the exception: its error is rethrown at
 * once, and no later directory or approach runs. If every approach fails to produce a collection and
 * at least one threw, the first error is rethrown rather than silently reporting "no node modules".
 */
export async function resolveFirstMatchingCollection(options: {
  pmApproaches: PM[]
  searchDirectories: string[]
  dependencies: Record<string, string> | undefined
  run: CollectorRunner
}): Promise<CollectedNodeModules | undefined> {
  const { pmApproaches, searchDirectories, dependencies, run } = options
  let fallback: CollectedNodeModules | undefined
  let firstError: Error | undefined

  for (const pm of pmApproaches) {
    for (const dir of searchDirectories) {
      log.info({ pm, searchDir: dir }, "searching for node modules")
      let deps: CollectedNodeModules
      try {
        deps = await run(pm, dir)
      } catch (error: any) {
        if (error?.code === ERR_INVALID_DEPENDENCY_NAME) {
          throw error
        }
        log.warn({ pm, searchDir: dir, error: error?.message ?? String(error) }, "node module collection failed, trying next search directory/approach")
        firstError ??= error instanceof Error ? error : new Error(String(error))
        continue
      }
      if (deps.nodeModules.length === 0) {
        log.info({ pm, searchDir: dir }, "no node modules found in collection, trying next search directory")
        continue
      }
      if (collectionMatchesAppDependencies(deps.nodeModules, dependencies, deps.logSummary)) {
        log.debug({ pm, searchDir: dir, depCount: deps.nodeModules.length }, "collected node modules")
        return deps
      }
      log.info({ pm, searchDir: dir }, "collected node modules do not match the target package, trying next search directory/approach")
      fallback ??= deps
    }
  }
  if (fallback == null && firstError != null) {
    throw firstError
  }
  return fallback
}

/** Extracts the package name from a `name@version` log-summary entry, handling `@scope/name@version`. */
function dependencyNameFromSummaryId(id: string): string {
  let at: number
  if (id.startsWith("@")) {
    // Scoped package: the version separator is the first `@` after the scope's `/`
    const slashIndex = id.indexOf("/")
    if (slashIndex === -1) {
      return id
    }
    at = id.indexOf("@", slashIndex + 1)
  } else {
    at = id.indexOf("@")
  }
  return at > 0 ? id.slice(0, at) : id
}

/**
 * Enforces {@link CommonConfiguration.allowMissingDependencies} against the finished collection
 * summary (issue #10058). Runs only after collection completes, so the error reports the COMPLETE
 * set of missing production dependencies at once instead of failing on the first one.
 *
 * Fail-closed by default: `false`, `null` and omitted all fail the build when a production
 * dependency is missing; `true` restores the historical warn-only behavior. When the option is a
 * `string[]`, only the listed dependency names are allowed to be missing — matched against the
 * package name parsed from the summary's `name@version` entries (scoped names included), with an
 * exact-entry match accepted as well.
 *
 * Only genuinely missing production dependencies (`PKG_NOT_FOUND` / `PKG_NOT_ON_DISK`) are fatal;
 * missing optional dependencies (`PKG_OPTIONAL_NOT_INSTALLED` / `PKG_OPTIONAL_PLATFORM_NOT_INSTALLED`)
 * never fail the build.
 *
 * @internal exported for tests
 */
export function enforceAllowMissingDependencies(allowMissingDependencies: boolean | Array<string> | null | undefined, logSummary: ModuleManager["logSummary"] | undefined): void {
  if (allowMissingDependencies === true) {
    return
  }
  const missing = new Set<string>([...(logSummary?.[LogMessageByKey.PKG_NOT_FOUND] ?? []), ...(logSummary?.[LogMessageByKey.PKG_NOT_ON_DISK] ?? [])])
  const allowed = new Set(Array.isArray(allowMissingDependencies) ? allowMissingDependencies : [])
  const fatal = Array.from(missing)
    .filter(id => !allowed.has(dependencyNameFromSummaryId(id)) && !allowed.has(id))
    .sort()
  if (fatal.length === 0) {
    return
  }
  throw new InvalidConfigurationError(
    `The following production dependencies could not be resolved during node-module collection:\n` +
      fatal.map(id => `  - ${id}`).join("\n") +
      `\nInstall the missing dependencies, list names in \`allowMissingDependencies\` to allow specific ones to be missing, or set \`allowMissingDependencies\` to true to only warn (electron-builder <= 26 behavior).` +
      `\nSee ${BUILD_CHANGES_URL}#allowmissingdependencies-now-fails-the-build`
  )
}

/** @internal */
export async function collectNodeModulesWithLogging(platformPackager: PlatformPackager<any>, arch: Arch | null) {
  const { tempDirManager, appDir, projectDir } = platformPackager

  // Drop packages whose `package.json` `cpu`/`os` is incompatible with the target arch/platform while
  // collecting (e.g. exclude `@esbuild/darwin-arm64` from the x64 slice). See NodeModulesCollector.
  // `null` arch (universal slices) disables the filter so both slices stay symmetric for the merge.
  const archFilter = arch == null ? undefined : { cpu: archToNodeCpu(arch), os: platformPackager.platform.nodeName }

  const searchDirectories = Array.from(new Set([appDir, projectDir, await platformPackager.getWorkspaceRoot()])).filter((it): it is string => isEmptyOrSpaces(it) === false)
  const pmApproaches = [await platformPackager.getPackageManager(), PM.TRAVERSAL]

  // The default-ignored packages are excluded from the copied `node_modules` — together with any
  // transitive dependency they alone require — because electron-builder already provides them another
  // way (the Electron runtime is embedded separately), so copying them would be redundant. They remain
  // valid production dependencies for tooling such as SBOM generation. See NodeModulesCollector.getNodeModules.
  const configuredIgnored = platformPackager.config.ignoredProductionDependencies
  const ignoredDependencies = configuredIgnored == null ? DEFAULT_IGNORED_PRODUCTION_DEPENDENCIES : configuredIgnored

  // An app that declares no production dependencies at all (neither as-installed nor via
  // `extraMetadata`) has nothing to bundle. Without this guard the search would skip the app's
  // empty `node_modules`, climb to the workspace root, and the vacuous match in
  // `collectionMatchesAppDependencies` would accept the entire hoisted workspace tree (#10033).
  const declaredDependencies = Object.keys({ ...platformPackager.originalMetadata.dependencies, ...platformPackager.metadata.dependencies })
  if (declaredDependencies.length === 0) {
    log.info(null, "app has no production dependencies, skipping node_modules bundling")
    return []
  }

  // Validate against the as-declared (pre-extraMetadata) production dependencies so a configured
  // `extraMetadata.dependencies` entry that isn't installed cannot reject a correct collection.
  const deps = await resolveFirstMatchingCollection({
    pmApproaches,
    searchDirectories,
    dependencies: platformPackager.originalMetadata.dependencies,
    run: (pm, dir) =>
      getCollectorByPackageManager(pm, dir, tempDirManager).getNodeModules({
        packageName: platformPackager.nodePackageName,
        archFilter,
        ignoredDependencies,
        devDependencyDirs: searchDirectories,
      }),
  })

  if (!deps?.nodeModules?.length) {
    log.warn({ searchDirectories: searchDirectories.map(it => log.filePath(it)) }, "no node modules returned while searching directories")
    return []
  }

  const summary = Object.entries(deps.logSummary ?? {}).filter(([, dependencies]) => Array.isArray(dependencies) && dependencies.length > 0)
  for (const [errorMessage, dependencies] of summary) {
    const logLevel = logMessageLevelByKey[errorMessage as LogMessageByKey] || "debug"
    log[logLevel]({ dependencies }, errorMessage)
  }

  // Fail-closed enforcement (issue #10058): collection is complete and the summary above has reached
  // the log, so failing here reports every missing production dependency at once.
  enforceAllowMissingDependencies(platformPackager.config.allowMissingDependencies, deps.logSummary)

  // Tripwire: the default-ignored packages are excluded because electron-builder already provides them
  // (e.g. the embedded Electron runtime), so a copy in `node_modules` is redundant. They only reach this
  // point unflagged when a user has removed them from `ignoredProductionDependencies`; record any that
  // are therefore about to be copied (present but not marked `excluded`) so the summary below warns.
  const bundledDefaultIgnored = deps.nodeModules.filter(it => !it.excluded && DEFAULT_IGNORED_PRODUCTION_DEPENDENCIES.includes(it.name)).map(it => it.name)
  if (bundledDefaultIgnored.length > 0) {
    log.warn({ dependencies: bundledDefaultIgnored }, "copied dependencies that shouldn't be needed, see ignoredProductionDependencies")
  }

  warnAboutDeprecatedElectronPackages(deps.nodeModules)

  return deps.nodeModules
}

/**
 * Long-deprecated Electron packages that v26 rejected outright as production dependencies.
 *
 * v27 dropped that guard without adding them to the default ignore list, so they are now copied into
 * the app instead of failing the build — and `electron-prebuilt` drags a full second Electron binary
 * (hundreds of MB) into app.asar with nothing in the log to explain the size jump.
 */
const DEPRECATED_ELECTRON_PACKAGES: Record<string, string> = {
  "electron-prebuilt": "renamed to `electron` in 2016 — replace it with `electron`",
  "electron-rebuild": "moved to `@electron/rebuild` — replace it and move it to devDependencies",
  "electron-nightly": "a full Electron distribution — move it to devDependencies if it is not meant to ship",
}

function warnAboutDeprecatedElectronPackages(nodeModules: Array<{ name: string; excluded?: boolean }>): void {
  const bundled = nodeModules.filter(it => !it.excluded && it.name in DEPRECATED_ELECTRON_PACKAGES)
  for (const { name } of bundled) {
    log.warn(
      { dependency: name, solution: `add "${name}" to ignoredProductionDependencies, or move it to devDependencies` },
      `${name} is declared in dependencies and is being packaged into your app (${DEPRECATED_ELECTRON_PACKAGES[name]}). ` +
        "electron-builder <= 26 rejected this outright; v27 removed that guard and does not exclude it by default. " +
        "See https://www.electron.build/docs/migration/v27-build-changes#electron-prebuilt-electron-rebuild-no-longer-error-and-are-not-excluded"
    )
  }
}
