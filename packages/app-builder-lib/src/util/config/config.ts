import { createRequire } from "node:module"
import { DebugLogger, InvalidConfigurationError, log, safeStringifyJson, statOrNull } from "builder-util"

const _requireResolve = createRequire(import.meta.url).resolve
import { deepAssign, Nullish } from "builder-util-runtime"

import { Lazy } from "lazy-val"
import * as path from "path"
import { Configuration } from "../../configuration.js"
import { DEFAULT_EXCLUDED_EXTENSIONS } from "../../fileMatcher.js"
import { FileSet, FilesBuildOptions } from "../../options/PlatformSpecificBuildOptions.js"
import { reactCra } from "../../presets/rectCra.js"
import { PACKAGE_VERSION } from "../../version.js"
import { getConfig as _getConfig, loadParentConfig, orNullIfFileNotExist, ReadConfigRequest } from "./load.js"
import { forwardFlatFileOptionReads, isPlainObject, normalizeFileOptions, replaceMergedConfigExcludedExts, validateExcludedExtensionsOptions } from "./fileOptions.js"
import { checkLegacyConfiguration } from "./legacyConfigGuard.js"
import { validateSchema } from "./schemaValidator.js"
import _fsExtra from "fs-extra"
const { readJson } = _fsExtra

// https://github.com/electron-userland/electron-builder/issues/1847
function mergePublish(config: Configuration, configFromOptions: Configuration) {
  // if config from disk doesn't have publish (or object), no need to handle, it will be simply merged by deepAssign
  const publish = Array.isArray(config.publish) ? configFromOptions.publish : null
  if (publish != null) {
    delete (configFromOptions as any).publish
  }

  // a copy of the root and platform `fileOptions` from before `deepAssign` merges into them, for replaceMergedConfigExcludedExts
  const fileConfig = normalizeFileOptions(config)
  deepAssign(config, configFromOptions)
  replaceMergedConfigExcludedExts(config, [fileConfig, configFromOptions])
  replaceMergedAllowedCredentials(config, [fileConfig, configFromOptions])

  if (publish == null) {
    return
  }

  const listOnDisk = config.publish as Array<any>
  if (listOnDisk.length === 0) {
    config.publish = publish
  } else {
    // apply to first
    deepAssign(listOnDisk[0], publish)
  }
}

export function createProjectMetadataLazy(projectDir: string): Lazy<Record<string, any> | null> {
  return new Lazy(() => orNullIfFileNotExist(readJson(path.join(projectDir, "package.json"))))
}

export async function getConfig(
  projectDir: string,
  configPath: string | null,
  configFromOptions: Configuration | Nullish,
  packageMetadata: Lazy<Record<string, any> | null> = createProjectMetadataLazy(projectDir)
): Promise<Configuration> {
  const configRequest: ReadConfigRequest = { packageKey: "build", configFilename: "electron-builder", projectDir, packageMetadata }
  const configAndEffectiveFile = await _getConfig<Configuration>(configRequest, configPath)
  // Before merging: a CLI `-c.files` must be added to a `fileOptions.files` from the config file, not conflict with it.
  // Both are normalized copies, so the caller's `configFromOptions` (the `config` passed to `build()`) is not rewritten.
  const config = normalizeFileOptions<Configuration>(configAndEffectiveFile == null ? {} : configAndEffectiveFile.result)
  if (configFromOptions != null) {
    mergePublish(config, normalizeFileOptions(configFromOptions))
  }

  if (configAndEffectiveFile != null) {
    log.info({ file: configAndEffectiveFile.configFile == null ? 'package.json ("build" field)' : configAndEffectiveFile.configFile }, "loaded configuration")
  }

  if (config.extends == null && config.extends !== null) {
    const metadata = (await packageMetadata.value) || {}
    const devDependencies = metadata.devDependencies
    const dependencies = metadata.dependencies
    if ((dependencies != null && "react-scripts" in dependencies) || (devDependencies != null && "react-scripts" in devDependencies)) {
      config.extends = "react-cra"
    } else if (devDependencies != null && "electron-webpack" in devDependencies) {
      let file = "electron-webpack/out/electron-builder.js"
      try {
        file = _requireResolve(file)
      } catch (_ignore) {
        file = _requireResolve("electron-webpack/electron-builder.yml")
      }
      config.extends = `file:${file}`
    }
  }

  const parentConfigs = await loadParentConfigsRecursively(config.extends, async configExtend => {
    if (configExtend === "react-cra") {
      const result = await reactCra(projectDir)
      log.info({ preset: configExtend }, "loaded parent configuration")
      return result
    } else {
      const { configFile, result } = await loadParentConfig<Configuration>(configRequest, configExtend)
      log.info({ file: configFile }, "loaded parent configuration")
      return result
    }
  })

  return doMergeConfigs([...parentConfigs, config])
}

function asArray(value: string[] | string | Nullish): string[] {
  return Array.isArray(value) ? value : typeof value === "string" ? [value] : []
}

async function loadParentConfigsRecursively(configExtends: Configuration["extends"], loader: (configExtend: string) => Promise<Configuration>): Promise<Configuration[]> {
  const configs = []

  for (const configExtend of asArray(configExtends)) {
    const result = await loader(configExtend)
    const parentConfigs = await loadParentConfigsRecursively(result.extends, loader)
    configs.push(...parentConfigs, result)
  }

  return configs
}

// normalize for easy merge
function normalizeFiles(fileOptions: FilesBuildOptions, name: "files" | "extraFiles" | "extraResources") {
  let value = fileOptions[name]
  if (value == null) {
    return
  }

  // copies, here and for every FileSet below: the list can be the caller's own (programmatic `config`)
  value = Array.isArray(value) ? value.slice() : [value]

  itemLoop: for (let i = 0; i < value.length; i++) {
    let item = value[i]
    if (typeof item === "string") {
      // merge with previous if possible
      if (i !== 0) {
        let prevItemIndex = i - 1
        let prevItem: FileSet
        do {
          prevItem = value[prevItemIndex--] as FileSet
        } while (prevItem == null)

        if (prevItem.from == null && prevItem.to == null) {
          if (prevItem.filter == null) {
            prevItem.filter = [item]
          } else {
            ;(prevItem.filter as Array<string>).push(item)
          }
          value[i] = null as any
          continue itemLoop
        }
      }

      item = {
        filter: [item],
      }
      value[i] = item
    } else if (Array.isArray(item)) {
      throw new InvalidConfigurationError(`fileOptions.${name} configuration is invalid, nested array not expected for index ${i}: ${item}`)
    } else {
      item = { ...item }
      if (item.filter != null) {
        item.filter = asArray(item.filter).slice()
      }
      value[i] = item
    }

    // make sure that merge logic is not complex - unify different presentations
    if (item.from === ".") {
      item.from = undefined
    }

    if (item.to === ".") {
      item.to = undefined
    }
  }

  fileOptions[name] = value.filter(it => it != null)
}

function isSimilarFileSet(value: FileSet, other: FileSet): boolean {
  return value.from === other.from && value.to === other.to
}

type Filter = FileSet["filter"]

function mergeFilters(value: Filter, other: Filter): string[] {
  return asArray(value).concat(asArray(other))
}

function mergeFileSets(lists: FileSet[][]): FileSet[] {
  const result: FileSet[] = []

  for (const list of lists) {
    for (const item of list) {
      const existingItem = result.find(i => isSimilarFileSet(i, item))
      if (existingItem) {
        existingItem.filter = mergeFilters(item.filter, existingItem.filter)
      } else {
        result.push(item)
      }
    }
  }

  return result
}

/**
 * `doMergeConfigs` takes configs in the order you would pass them to
 * Object.assign as sources.
 */
export function doMergeConfigs(inputConfigs: Configuration[]): Configuration {
  // Copies (root, platform sections and their `fileOptions`): `normalizeFiles`, `deepAssign` and
  // `forwardFlatFileOptionReads` write into them, and they can be the caller's own objects.
  const configs = inputConfigs.map(it => normalizeFileOptions(it))
  for (const config of configs) {
    // A non-object `fileOptions` is left as is for `checkLegacyConfiguration` to report.
    if (isPlainObject(config.fileOptions)) {
      normalizeFiles(config.fileOptions, "files")
      normalizeFiles(config.fileOptions, "extraFiles")
      normalizeFiles(config.fileOptions, "extraResources")
    }
  }

  // `deepAssign` prioritises latter configs, while `mergeFilesSets` prioritises
  // former configs, so we have to reverse the order, because latter configs
  // must have higher priority.
  const fileLists = configs.map(config => (config.fileOptions?.files ?? []) as FileSet[]).reverse()

  // copies of the root and platform `fileOptions` from before `deepAssign` merges the later configs into them, for replaceMergedConfigExcludedExts
  const layers = configs.map(it => normalizeFileOptions(it))
  const result = deepAssign(getDefaultConfig(), ...configs)
  if (result.fileOptions == null || isPlainObject(result.fileOptions)) {
    result.fileOptions = { ...result.fileOptions, files: mergeFileSets(fileLists) }
  }
  replaceMergedConfigExcludedExts(result, layers)
  replaceMergedAllowedCredentials(result, layers)
  forwardFlatFileOptionReads(result)
  return result
}

// The objects with an `allowedCredentials` list: Azure Trusted Signing, macOS signing and the Snap Store credentials
const ALLOWED_CREDENTIALS_OWNERS: ReadonlyArray<readonly [string] | readonly [string, string]> = [
  ["win", "sign"],
  ["mac", "sign"],
  ["mas", "sign"],
  ["masDev", "sign"],
  ["mac"],
  ["mas"],
  ["masDev"],
  ["snapcraft"],
]

/**
 * Sets the `allowedCredentials` of `win.sign`, `mac.sign`, `mas.sign`, `masDev.sign`, `mac`, `mas`, `masDev` and `snapcraft` of `merged` (the `deepAssign` of `layers`) to
 * the value of the last layer that sets it. `deepAssign` merges two arrays, but a later configuration (`extends` child, or the configuration passed
 * to `build()` / `-c`) must be able to narrow the credential sources a parent allows. The owning object is replaced by a copy, since `deepAssign`
 * may have left it shared with one of `layers`.
 */
function replaceMergedAllowedCredentials(merged: Configuration, layers: ReadonlyArray<Configuration | Nullish>): void {
  const root: unknown = merged
  for (const ownerPath of ALLOWED_CREDENTIALS_OWNERS) {
    const parent: unknown = ownerPath.length === 1 || !isPlainObject(root) ? root : root[ownerPath[0]]
    const key = ownerPath[ownerPath.length - 1]
    if (!isPlainObject(parent) || !isPlainObject(parent[key])) {
      continue
    }
    for (let i = layers.length - 1; i >= 0; i--) {
      let owner: unknown = layers[i]
      for (const name of ownerPath) {
        owner = isPlainObject(owner) ? owner[name] : undefined
      }
      if (isPlainObject(owner) && owner.allowedCredentials !== undefined) {
        if (parent[key].allowedCredentials !== owner.allowedCredentials) {
          parent[key] = { ...parent[key], allowedCredentials: owner.allowedCredentials }
        }
        break
      }
    }
  }
}

function getDefaultConfig(): Configuration {
  return {
    directories: {
      output: "dist",
      buildResources: "build",
    },
  }
}

/**
 * Configuration fields that hold a credential, masked in addition to every field that matches the sensitive-name patterns of
 * safeStringifyJson (password, token, secret, auth, credential, apikey, passphrase, `*key`): a certificate or Snap Store login, as a
 * base64 value or a link to one, a PKCS#11 key URI, which can carry the token PIN (`pin-value=`), an HSM key container name (see
 * WindowsHsmSigningConfig.keyContainer), and the publish `requestHeaders` (an object, so written as a whole as `<stripped sensitive data>`).
 */
const CONFIG_SECRET_FIELD_NAMES = ["cscLink", "cscInstallerLink", "pkcs11KeyUri", "keyContainer", "requestHeaders"]

/**
 * The user info of a URL, in text that starts right after its `//` (or where user info without `//` starts): up to the last `@`, so that an
 * unencoded `/`, `?`, `#` or `@` in the password is covered too. Linear: anchored, so it is tried at one position only.
 */
const URL_USER_INFO = /^.*@/

/**
 * In text without `//`: the `name=` prefix (or nothing) before user info that has a `:` before its first `@`, such as the proxy
 * `--proxy=user:password@host:8080`, so that `user@host` and `git@host:owner/repo.git` do not match. Linear: anchored, and each part
 * stops at the first `=`, `:` or `@`.
 */
const USER_INFO_PREFIX_WITHOUT_SLASHES = /^(?:[^=@]*=)?(?=[^:@]*:.*@)/

/** A URL query, from a `?` up to the next `#`. Linear: a match cannot run past the next `#`. */
const URL_QUERY = /\?[^#]*/g

/**
 * `data` (the configuration, a part of it, or an object that holds one, such as a publish configuration or a build event) as JSON for
 * builder-effective-config.yaml, the debug log and builder-debug.yml, with the secrets it can recognize masked: the values of sensitive
 * fields at any depth (see safeStringifyJson, plus every CONFIG_SECRET_FIELD_NAMES field), a string as a fingerprint and any other value
 * as `<stripped sensitive data>`, and in every other string the user info and the query parameter values of URLs as `<redacted>`.
 */
export function safeStringifyConfig(data: unknown, skippedNames: Set<string> = new Set()): string {
  // a configuration is not server data: every masked value is fingerprinted, so that equal values stay recognizable
  const json = safeStringifyJson(data, new Set([...CONFIG_SECRET_FIELD_NAMES, ...skippedNames]), Number.POSITIVE_INFINITY)
  return JSON.stringify(redactUrlCredentials(JSON.parse(json)), null, 2)
}

/** Redacts, in place, the URL credentials in every string of the parsed JSON. */
function redactUrlCredentials(value: any): any {
  if (typeof value === "string") {
    return value.replace(/\S+/g, redactUrlCredentialsInWord)
  }
  if (value != null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      value[key] = redactUrlCredentials(value[key])
    }
  }
  return value
}

// a parameter whose value is empty or only `=` padding (`YWI=`, `dGVzdA==`, or `dGVzdA=%3D` once URLSearchParams wrote it back) is a bare base64
// token, not a name with a value. A name with an empty value (`token=`) cannot be told apart from it and is written the same way.
const EMPTY_OR_PADDING_VALUE = /^(?:=|%3D)*$/i

/**
 * `parameters` (the text of a query after its `?`, up to a `#`) with every parameter value replaced by `<redacted>`: `name=value` as
 * `name=<redacted>`, a parameter without `=`, or with nothing or only `=` padding after its first `=` (a bare token), as `<redacted>`.
 */
function redactQueryParameters(parameters: string): string {
  return parameters
    .split("&")
    .map(parameter => {
      if (parameter === "") {
        return parameter
      }
      const separator = parameter.indexOf("=")
      return separator < 0 || EMPTY_OR_PADDING_VALUE.test(parameter.slice(separator + 1)) ? "<redacted>" : `${parameter.slice(0, separator + 1)}<redacted>`
    })
    .join("&")
}

/**
 * `word` (text without whitespace, such as `https://user:password@host/path?token=value` or `--registry=//user:password@host`) with the
 * user info and the query parameter values of the URLs in it replaced by `<redacted>`; the parameter names are kept, except where nothing
 * or only `=` padding follows the first `=` (see redactQueryParameters). Text with `//` is a
 * URL from its first `//`, and text without `//` only when it has user info with a `:` (see USER_INFO_PREFIX_WITHOUT_SLASHES), so
 * `user@host` and `git@host:owner/repo.git` stay as they are. The user info is masked first, up to the last `@` (see URL_USER_INFO), so a
 * `/`, `?`, `#` or `@` in a password does not leak; an `@` elsewhere, such as in a path (`/npm/@scope/pkg`) or a query
 * (`?email=a@b.com&token=value`), masks the text before it too, and when that text has a `?` that no `#` follows, the text after the `@`
 * up to the next `#` is masked as the rest of that query. Every `?` left after that starts a query, so a second URL in the same word is
 * covered too.
 */
function redactUrlCredentialsInWord(word: string): string {
  const slashes = word.indexOf("//")
  const urlStart = slashes < 0 ? USER_INFO_PREFIX_WITHOUT_SLASHES.exec(word)?.[0].length : slashes + 2
  if (urlStart == null) {
    return word
  }
  const userInfo = URL_USER_INFO.exec(word.slice(urlStart))?.[0] ?? ""
  let rest = word.slice(urlStart + userInfo.length)
  // a `?` in the masked user info that no `#` follows starts a query (a URL parser ends the user info there), with an `@` in it, so the text
  // after the `@` up to the next `#` is the rest of that query: `b.com&token=value` in `?email=a@b.com&token=value`
  if (userInfo.lastIndexOf("?") > userInfo.lastIndexOf("#")) {
    rest = rest.replace(/^[^#]*/, redactQueryParameters)
  }
  rest = rest.replace(URL_QUERY, query => `?${redactQueryParameters(query.slice(1))}`)
  return `${word.slice(0, urlStart)}${userInfo === "" ? "" : "<redacted>@"}${rest}`
}

const schemeDataPromise = new Lazy(() => readJson(path.join(import.meta.dirname, "..", "..", "..", "scheme.json")))

export async function validateConfiguration(config: Configuration, debugLogger: DebugLogger) {
  // Runs first so a v26 option produces a targeted "moved to X" message instead of ajv's generic
  // "has an unknown property" — see util/config/legacyConfigGuard.ts.
  checkLegacyConfiguration(config)

  validateSchema(await schemeDataPromise.value, config, {
    name: `electron-builder ${PACKAGE_VERSION}`,
    postFormatter: (formattedError, error): string => {
      if (debugLogger.isEnabled) {
        // the value that failed (`data`, with the verbose option) is left out: the configuration, with its secrets masked, is in the
        // "effective config" debug line
        const { data: _data, ...rest } = error
        debugLogger.add("invalidConfig", safeStringifyConfig(rest))
      }

      const site = "https://www.electron.build"
      let url = `${site}/configuration`
      const targets = new Set(["mac", "dmg", "pkg", "mas", "win", "nsis", "appx", "linux", "appimage", "snap"])
      const firstSegment = (error.instancePath ?? "").split("/").filter(Boolean)[0]?.toLowerCase()
      if (firstSegment != null && targets.has(firstSegment)) {
        url = `${site}/${firstSegment}`
      }

      return `${formattedError}\n  How to fix:
  1. Open ${url}
  2. Search the option name on the page (or type in into Search to find across the docs).
    * Not found? The option was deprecated or not exists (check spelling).
    * Found? Check that the option in the appropriate place. e.g. "title" only in the "dmg", not in the root.
`
    },
  })

  validateExcludedExtensionsOptions(config, DEFAULT_EXCLUDED_EXTENSIONS)
}

const DEFAULT_APP_DIR_NAMES = ["app", "www"]

export async function computeDefaultAppDirectory(projectDir: string, userAppDir: string | Nullish): Promise<string> {
  if (userAppDir != null) {
    const absolutePath = path.resolve(projectDir, userAppDir)
    const stat = await statOrNull(absolutePath)
    if (stat == null) {
      throw new InvalidConfigurationError(`Application directory ${userAppDir} doesn't exist`)
    } else if (!stat.isDirectory()) {
      throw new InvalidConfigurationError(`Application directory ${userAppDir} is not a directory`)
    } else if (projectDir === absolutePath) {
      log.warn({ appDirectory: userAppDir }, `Specified application directory equals to project dir — superfluous or wrong configuration`)
    }
    return absolutePath
  }

  for (const dir of DEFAULT_APP_DIR_NAMES) {
    const absolutePath = path.join(projectDir, dir)
    const packageJson = path.join(absolutePath, "package.json")
    const stat = await statOrNull(packageJson)
    if (stat != null && stat.isFile()) {
      return absolutePath
    }
  }
  return projectDir
}
