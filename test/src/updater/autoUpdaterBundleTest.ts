import { spawnSync } from "child_process"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { build, type Plugin } from "vite"
import { describe, expect, test } from "vitest"

// Apps commonly bundle their Electron main process (Vite/Rollup, esbuild) with electron-updater inlined. The
// `autoUpdater` export must still find its platform updater inside the bundle, and loading the bundle must not
// depend on `import.meta.url`, which esbuild leaves empty in a CommonJS bundle.

const PACKAGES_DIR = path.resolve(__dirname, "../../../packages")
const toPosix = (file: string) => file.replace(/\\/g, "/")

// Electron resolves "electron" to its built-in API from any base directory. Emulate that in plain Node with a stub of
// what the updater constructors touch, and fake process.platform so doLoadAutoUpdater picks each platform's updater. On Linux it
// reads the package type from resources/package-type, which the preload points at a directory of the test.
// Every updater constructor reads the app version: globalThis.getVersionCalls tells whether an updater was created.
const PRELOAD = `
const Module = require("node:module")
const { EventEmitter } = require("node:events")
Object.defineProperty(process, "platform", { value: process.env.FAKE_PLATFORM })
process.resourcesPath = process.env.FAKE_RESOURCES_PATH
globalThis.getVersionCalls = 0
const app = Object.assign(new EventEmitter(), {
  whenReady: () => Promise.resolve(), getName: () => "bundled-app", getAppPath: () => __dirname,
  getPath: () => __dirname, isPackaged: false, quit() {}, relaunch() {},
  getVersion() {
    globalThis.getVersionCalls++
    return "1.0.0"
  },
})
const electron = {
  app, autoUpdater: new EventEmitter(), powerMonitor: new EventEmitter(), BrowserWindow: { getAllWindows: () => [] },
  session: { fromPartition: () => ({}) }, net: {}, Notification: class {},
}
const load = Module._load
Module._load = function (request, ...args) {
  return request === "electron" ? electron : load.call(this, request, ...args)
}
`

// The export stands for the updater it creates on the first operation on it, and gives the results the updater gives.
const ENTRY = `
import { EventEmitter } from "node:events"
import { inspect } from "node:util"
import { AppImageUpdater, AppUpdater, autoUpdater, BaseUpdater, DebUpdater, MacUpdater, NsisUpdater, PacmanUpdater, RpmUpdater, TarGzUpdater } from ${JSON.stringify(
  toPosix(path.join(PACKAGES_DIR, "electron-updater/src/index.ts"))
)}

const getVersionCallsBeforeFirstAccess = globalThis.getVersionCalls
console.log("UPDATER=" + autoUpdater.constructor.name)
const createdOnFirstAccess = globalThis.getVersionCalls > getVersionCallsBeforeFirstAccess

const classes = { EventEmitter, AppUpdater, BaseUpdater, AppImageUpdater, DebUpdater, MacUpdater, NsisUpdater, PacmanUpdater, RpmUpdater, TarGzUpdater }
const classNamesWhere = predicate => Object.keys(classes).filter(name => predicate(classes[name]))
const emitter = new EventEmitter()
emitter.on("check", autoUpdater.checkForUpdates)
emitter.removeListener("check", autoUpdater.checkForUpdates)

// steps that give the same results on any object
const objectSteps = object => {
  const observeAdded = () => [object.added, "added" in object, Object.hasOwn(object, "added"), Object.keys(object).includes("added")]
  Object.defineProperty(object, "added", { value: 1, writable: true, enumerable: true, configurable: true })
  const added = observeAdded()
  const deleted = delete object.added
  // a descriptor without configurable defines a property that is not configurable
  Object.defineProperty(object, "fixed", { value: 2, enumerable: true })
  const prototype = Object.create(Object.getPrototypeOf(object), { inherited: { value: 3 } })
  Object.setPrototypeOf(object, prototype)
  return {
    added,
    deleted,
    afterDelete: observeAdded(),
    fixed: [Object.getOwnPropertyDescriptor(object, "fixed")?.value, Object.keys(object).includes("fixed")],
    prototype: [Object.getPrototypeOf(object) === prototype, object.inherited],
  }
}

const operations = {
  getVersionCallsBeforeFirstAccess,
  createdOnFirstAccess,
  instanceOf: classNamesWhere(type => autoUpdater instanceof type),
  constructorIs: classNamesWhere(type => autoUpdater.constructor === type),
  constructorName: autoUpdater.constructor.name,
  inOperator: "autoDownload" in autoUpdater,
  keysIncludeAutoDownload: Object.keys(autoUpdater).includes("autoDownload"),
  hasAutoDownloadDescriptor: Object.getOwnPropertyDescriptor(autoUpdater, "autoDownload") !== undefined,
  sameMethodOnEachRead: autoUpdater.checkForUpdates === autoUpdater.checkForUpdates,
  listenersAfterRemove: emitter.listenerCount("check"),
  onReturnsAutoUpdater: autoUpdater.on("update-available", () => {}) === autoUpdater,
  // a method passed as a callback runs on the updater, whatever this it is called with
  detachedCalls: [Reflect.apply(autoUpdater.isUpdaterActive, emitter, []), Reflect.apply(autoUpdater.on, undefined, ["update-available", () => {}]) === autoUpdater],
  inspectedFirstLine: inspect(autoUpdater).split("\\n", 1)[0],
  objectSteps: { autoUpdater: objectSteps(autoUpdater), plainObject: objectSteps({}) },
}
// refused, so that the export keeps reporting the prototype of the updater
operations.preventExtensions = [Reflect.preventExtensions(autoUpdater), Object.isExtensible(autoUpdater), autoUpdater instanceof AppUpdater]
console.log("OPERATIONS=" + JSON.stringify(operations))
// as documented in "macOS: apps the current user cannot replace" of the auto-update page
if (autoUpdater instanceof MacUpdater) {
  autoUpdater.allowAdministratorPrompt = false
  const { status } = autoUpdater.installAccess()
  console.log("MAC=" + autoUpdater.allowAdministratorPrompt + " " + ["writable", "administrator-required", "read-only-volume"].includes(status))
}
`

// esbuild --format=cjs replaces import.meta with an empty object
const emptyImportMeta: Plugin = {
  name: "empty-import-meta",
  transform: code => (code.includes("import.meta.url") ? code.replaceAll("import.meta.url", "undefined") : null),
}

const bundles = [
  { name: "CommonJS bundle", format: "cjs", file: "main.cjs", plugins: [] },
  { name: "ES module bundle", format: "es", file: "main.mjs", plugins: [] },
  { name: "CommonJS bundle without import.meta.url", format: "cjs", file: "main.cjs", plugins: [emptyImportMeta] },
] as const

// the package type is written to resources/package-type for the deb, rpm and pacman targets (and tar.gz with linux.tarGzAutoUpdate); an AppImage has none
const expectedUpdaters = [
  ["win32", null, "NsisUpdater"],
  ["darwin", null, "MacUpdater"],
  ["linux", null, "AppImageUpdater"],
  ["linux", "deb", "DebUpdater"],
  ["linux", "rpm", "RpmUpdater"],
  ["linux", "pacman", "PacmanUpdater"],
  // the tar.gz target with linux.tarGzAutoUpdate
  ["linux", "tar.gz", "TarGzUpdater"],
] as const

// what objectSteps of ENTRY gives on a plain object (JSON writes undefined as null)
const plainObjectSteps = { added: [1, true, true, true], deleted: true, afterDelete: [null, false, false, false], fixed: [2, true], prototype: [true, 3] }

describe("autoUpdater inlined into a bundled main process", () => {
  for (const bundle of bundles) {
    test(bundle.name, { timeout: 120_000 }, async context => {
      const dir = await context.tmpDir.createTempDir()
      const preloadFile = path.join(dir, "preload.cjs")
      await writeFile(preloadFile, PRELOAD)
      await writeFile(path.join(dir, "entry.mjs"), ENTRY)

      await build({
        configFile: false,
        root: dir,
        logLevel: "silent",
        plugins: [...bundle.plugins],
        resolve: {
          alias: [
            { find: /^builder-util-runtime\/internal$/, replacement: path.join(PACKAGES_DIR, "builder-util-runtime/src/indexInternal.ts") },
            { find: /^builder-util-runtime$/, replacement: path.join(PACKAGES_DIR, "builder-util-runtime/src/index.ts") },
          ],
        },
        build: {
          ssr: "entry.mjs",
          outDir: "out",
          target: "node22",
          minify: false,
          rollupOptions: {
            external: ["electron"],
            // the sources re-export interfaces without `export type`, which tsc erases but Rollup sees as missing
            shimMissingExports: true,
            output: { format: bundle.format, entryFileNames: bundle.file },
          },
        },
        ssr: { noExternal: true, target: "node" },
      })

      for (const [platform, packageType, updater] of expectedUpdaters) {
        const resourcesPath = path.join(dir, "resources", packageType ?? "none")
        await mkdir(resourcesPath, { recursive: true })
        if (packageType != null) {
          await writeFile(path.join(resourcesPath, "package-type"), packageType)
        }
        const result = spawnSync(process.execPath, ["--require", preloadFile, path.join(dir, "out", bundle.file)], {
          env: { ...process.env, FAKE_PLATFORM: platform, FAKE_RESOURCES_PATH: resourcesPath },
          encoding: "utf8",
        })
        expect({ platform, packageType, status: result.status, output: result.stdout + result.stderr }).toMatchObject({
          status: 0,
          output: expect.stringMatching(new RegExp(`^UPDATER=.*${updater}`, "m")),
        })
        const operations = JSON.parse(/^OPERATIONS=(.*)$/m.exec(result.stdout)?.[1] ?? "null")
        expect({ platform, packageType, operations }).toEqual({
          platform,
          packageType,
          operations: {
            getVersionCallsBeforeFirstAccess: 0,
            createdOnFirstAccess: true,
            instanceOf: expect.arrayContaining(["EventEmitter", "AppUpdater", updater]),
            constructorIs: [updater],
            constructorName: updater,
            inOperator: true,
            keysIncludeAutoDownload: true,
            hasAutoDownloadDescriptor: true,
            sameMethodOnEachRead: true,
            listenersAfterRemove: 0,
            onReturnsAutoUpdater: true,
            detachedCalls: [false, true],
            // util.inspect marks an object that it meets again inside itself with <ref *1>
            inspectedFirstLine: expect.stringMatching(new RegExp(`^(<ref \\*\\d+> )?${updater} \\{$`)),
            objectSteps: { autoUpdater: plainObjectSteps, plainObject: plainObjectSteps },
            preventExtensions: [false, true, true],
          },
        })
        expect({ platform, macBranch: /^MAC=(.*)$/m.exec(result.stdout)?.[1] }).toEqual({ platform, macBranch: platform === "darwin" ? "false true" : undefined })
      }
    })
  }
})
