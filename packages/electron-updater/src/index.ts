import fsExtra from "fs-extra"
import * as path from "path"
import { AppUpdater } from "./AppUpdater.js"
import { AppImageUpdater } from "./AppImageUpdater.js"
import { DebUpdater } from "./DebUpdater.js"
import { MacUpdater } from "./MacUpdater.js"
import { NsisUpdater } from "./NsisUpdater.js"
import { PacmanUpdater } from "./PacmanUpdater.js"
import { RpmUpdater } from "./RpmUpdater.js"
import { TarGzUpdater } from "./TarGzUpdater.js"

import type { UpdateInfo } from "builder-util-runtime"

export { BaseUpdater } from "./BaseUpdater.js"
export { BitbucketProvider } from "./providers/BitbucketProvider.js"
export { GitHubProvider } from "./providers/GitHubProvider.js"
export { GitLabProvider } from "./providers/GitLabProvider.js"
export { KeygenProvider } from "./providers/KeygenProvider.js"
export { PrivateGitHubProvider } from "./providers/PrivateGitHubProvider.js"
export { ProviderRuntimeOptions } from "./providers/Provider.js"
export { AppImageUpdater, AppUpdater, DebUpdater, MacUpdater, NsisUpdater, PacmanUpdater, RpmUpdater, TarGzUpdater }
export { MacInstallAccess } from "./MacUpdater.js"
export { NoOpLogger } from "./util.js"

export { Provider } from "./providers/Provider.js"

export * from "./types.js"

function doLoadAutoUpdater(): AppUpdater {
  let updater: any
  if (process.platform === "win32") {
    updater = new NsisUpdater()
  } else if (process.platform === "darwin") {
    updater = new MacUpdater()
  } else {
    updater = new AppImageUpdater()
    try {
      const identity = path.join(process.resourcesPath, "package-type")
      if (!fsExtra.existsSync(identity)) {
        return updater
      }
      const fileType = fsExtra.readFileSync(identity).toString().trim()
      switch (fileType) {
        case "deb":
          updater = new DebUpdater()
          break
        case "rpm":
          updater = new RpmUpdater()
          break
        case "pacman":
          updater = new PacmanUpdater()
          break
        // written by the tar.gz target with linux.tarGzAutoUpdate
        case "tar.gz":
          updater = new TarGzUpdater()
          break
        default:
          break
      }
    } catch (error: any) {
      updater.logger.warn(
        `Unable to detect 'package-type' for autoUpdater (rpm/deb/pacman/tar.gz support). If you'd like to expand support, please consider contributing to electron-builder: ${error.message}`
      )
    }
  }
  return updater
}

let _autoUpdater: AppUpdater | undefined

function loadAutoUpdater(): AppUpdater {
  if (_autoUpdater === undefined) {
    _autoUpdater = doLoadAutoUpdater()
  }
  return _autoUpdater
}

// one bound function per method, so that every read of a method gives the same function and a listener added with it can be removed with it
const boundMethods = new WeakMap<(...args: Array<unknown>) => unknown, (...args: Array<unknown>) => unknown>()

// The updater is created on the first operation on the export. The export forwards operations to the updater, apart from isExtensible and
// preventExtensions (see below), so that it gives the results the updater gives. Methods are bound to the export, so that a method passed
// as a callback, such as `setInterval(autoUpdater.checkForUpdates, ms)`, runs on the updater and `autoUpdater.on(...)` returns the export.
export const autoUpdater: AppUpdater = new Proxy(
  // util.inspect formats a proxy with the custom inspect function of its target, which it reads without calling a trap
  Object.assign({} as AppUpdater, { [Symbol.for("nodejs.util.inspect.custom")]: () => loadAutoUpdater() }),
  {
    get(_target, prop) {
      const value = Reflect.get(loadAutoUpdater(), prop)
      // the constructor stays the updater's class
      if (typeof value !== "function" || prop === "constructor") {
        return value
      }
      const cached = boundMethods.get(value)
      if (cached !== undefined) {
        return cached
      }
      const bound = value.bind(autoUpdater)
      boundMethods.set(value, bound)
      return bound
    },
    set(_target, prop, value) {
      return Reflect.set(loadAutoUpdater(), prop, value)
    },
    has(_target, prop) {
      return Reflect.has(loadAutoUpdater(), prop)
    },
    ownKeys() {
      return Reflect.ownKeys(loadAutoUpdater())
    },
    getOwnPropertyDescriptor(_target, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(loadAutoUpdater(), prop)
      // a proxy may report a property as not configurable only when its target has that property, not configurable, and the target has none of the updater's properties
      return descriptor === undefined ? undefined : { ...descriptor, configurable: true }
    },
    defineProperty(_target, prop, descriptor) {
      return Reflect.defineProperty(loadAutoUpdater(), prop, descriptor)
    },
    deleteProperty(_target, prop) {
      return Reflect.deleteProperty(loadAutoUpdater(), prop)
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(loadAutoUpdater())
    },
    setPrototypeOf(_target, prototype) {
      return Reflect.setPrototypeOf(loadAutoUpdater(), prototype)
    },
    // the target stays extensible: a proxy of a target that is not extensible must report the prototype and the own properties of the target
    preventExtensions() {
      return false
    },
  }
)

export type VerifyUpdateSupport = (updateInfo: UpdateInfo) => boolean | Promise<boolean>
