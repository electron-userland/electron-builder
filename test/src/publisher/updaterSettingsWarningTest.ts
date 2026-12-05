import { Arch, Platform } from "app-builder-lib"
import { findUpdaterSettingsMentions, UpdaterSettingsMentions, warnAboutUpdaterSettings } from "app-builder-lib/src/publish/updaterSettingsCheck"
import { PublishManager } from "app-builder-lib/src/publish/PublishManager"
import { dynamicImport } from "app-builder-lib/src/util/dynamicImport"
import { mayRequireCrossOriginHeaders, maySupportAllowUnverifiedLinuxPackages } from "app-builder-lib/src/util/electronUpdaterCompatibility"
import { findAppElectronUpdater } from "app-builder-lib/src/util/packageMetadata"
import { log, TmpDir } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { outputFile, outputJson, pathExists, rename, rm, symlink, writeFile } from "fs-extra"
import { readdir, readFile } from "fs/promises"
import Module from "node:module"
import * as path from "path"
import ts from "typescript"
import { afterEach, beforeEach, describe, test, vi } from "vitest"

// electron-updater rejects every update check and download until the app sets autoUpdater.crossOriginHeaders, which a developer who
// never runs the updater before a release does not see: a build that writes app-update.yml warns when no app file mentions the property.
// With autoUpdater.allowUnverifiedLinuxPackages = false, an unsigned rpm update fails to install: a build with an rpm target that writes
// update info warns when an app file sets it. One scan of the app files looks for both.

const docs = "https://www.electron.build/docs/migration/v27-runtime-changes#cross-origin-headers"
const PACKAGES_DIR = path.resolve(import.meta.dirname, "../../../packages")
const assignment = "autoUpdater.crossOriginHeaders = () => []\n"

beforeEach(() => {
  log.resetLimits()
  vi.stubEnv("PUBLISH_FOR_PULL_REQUEST", "true")
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "KEYGEN_TOKEN", "BITBUCKET_TOKEN"]) {
    vi.stubEnv(name, "")
  }
  // pnpm's bin shims set NODE_PATH to the repo's virtual store, which makes the workspace electron-updater resolvable from any directory
  vi.stubEnv("NODE_PATH", undefined)
  ;(Module as any)._initPaths()
})

afterEach(() => {
  vi.unstubAllEnvs()
  ;(Module as any)._initPaths()
  vi.restoreAllMocks()
})

interface ProjectOptions {
  /** the installed electron-updater version, or null for none */
  installed?: string | null
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/** A project dir and the Packager fields the check reads. */
async function createProject(tmpDir: TmpDir, { installed = "7.0.0", dependencies = {}, devDependencies = { "electron-updater": "^7.0.0" } }: ProjectOptions = {}) {
  const projectDir = await tmpDir.getTempDir({ prefix: "cross-origin-headers-project" })
  if (installed != null) {
    await outputJson(path.join(projectDir, "node_modules", "electron-updater", "package.json"), { name: "electron-updater", version: installed })
  }
  const metadata = { name: "test-app", version: "1.0.0", dependencies, devDependencies }
  return { projectDir, metadata, devMetadata: metadata, config: {} }
}

/** A resources dir whose app directory (`resources/app`) holds `files` (relative path to content). */
async function createAppDir(tmpDir: TmpDir, files: Record<string, string>): Promise<string> {
  const resourcesDir = path.join(await tmpDir.getTempDir({ prefix: "cross-origin-headers-app" }), "resources")
  for (const [file, content] of Object.entries(files)) {
    await outputFile(path.join(resourcesDir, "app", file), content)
  }
  return resourcesDir
}

/** A resources dir whose app.asar holds `files`, with the ones matching `unpack` in app.asar.unpacked. */
async function createAsar(tmpDir: TmpDir, files: Record<string, string>, unpack?: string): Promise<string> {
  const dir = await tmpDir.getTempDir({ prefix: "cross-origin-headers-asar" })
  for (const [file, content] of Object.entries(files)) {
    await outputFile(path.join(dir, "src", file), content)
  }
  const resourcesDir = path.join(dir, "resources")
  const { createPackageWithOptions } = await dynamicImport<any>("@electron/asar")
  await createPackageWithOptions(path.join(dir, "src"), path.join(resourcesDir, "app.asar"), unpack == null ? {} : { unpack })
  return resourcesDir
}

/** The check with the scan of `resourcesDir`, as a build runs it. */
function warn(project: Parameters<typeof warnAboutUpdaterSettings>[0], resourcesDir: string, packsRpmUpdate = false) {
  return warnAboutUpdaterSettings(project, packsRpmUpdate, () => findUpdaterSettingsMentions(resourcesDir))
}

async function findCrossOriginHeadersMention(resourcesDir: string) {
  return (await findUpdaterSettingsMentions(resourcesDir))?.crossOriginHeaders ?? null
}

function spyWarnings() {
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  warn.mockClear()
  return () => warn.mock.calls.filter(([, message]) => typeof message === "string" && message.includes("no assignment of crossOriginHeaders in the app's files"))
}

function spyLinuxPackagesWarnings() {
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  warn.mockClear()
  return () => warn.mock.calls.filter(([, message]) => typeof message === "string" && message.includes("allowUnverifiedLinuxPackages = false"))
}

const noMention = { "main.js": 'require("electron-updater").autoUpdater.checkForUpdates()\n' }

describe("the warning", () => {
  test("names the error, the fix and the migration guide", async ({ expect, tmpDir }) => {
    const crossOriginWarnings = spyWarnings()
    await warn(await createProject(tmpDir), await createAppDir(tmpDir, noMention))

    expect(crossOriginWarnings()).toHaveLength(1)
    const [fields, message] = crossOriginWarnings()[0] as unknown as [Record<string, string>, string]
    expect(message).toContain("found no assignment of crossOriginHeaders in the app's files (outside node_modules and source maps)")
    expect(message).toContain("in a file that bundles electron-updater, only an assignment such as autoUpdater.crossOriginHeaders = () => [] counts")
    expect(message).toContain("If a dependency sets it, or the app sets it in another way, check for updates once from a packaged build to confirm.")
    expect(message).toContain("electron-updater rejects every update check and download of the installed app with ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED")
    expect(fields.solution).toContain("autoUpdater.crossOriginHeaders = () => []")
    expect(message.endsWith(` See ${docs}`)).toBe(true)
    // the rule itself names no version
    expect(`${message} ${fields.solution}`.replace(docs, "")).not.toMatch(/electron-updater \d|electron-builder \d|\bv\d\d|\b(now|no longer)\b/i)
  })

  test("only for an app whose electron-updater may require the property", async ({ expect, tmpDir }) => {
    const crossOriginWarnings = spyWarnings()
    const resourcesDir = await createAppDir(tmpDir, noMention)
    await warn(await createProject(tmpDir, { installed: null, devDependencies: { electron: "^30.0.0" } }), resourcesDir)
    await warn(await createProject(tmpDir, { installed: "6.8.11" }), resourcesDir)
    expect(crossOriginWarnings()).toHaveLength(0)
    await warn(await createProject(tmpDir, { installed: "7.0.0-alpha.14" }), resourcesDir)
    expect(crossOriginWarnings()).toHaveLength(1)
  })

  test("after the warning, a later build in the process reads neither the project nor the app", async ({ expect, tmpDir }) => {
    spyWarnings()
    await warn(await createProject(tmpDir), await createAppDir(tmpDir, noMention))
    const unreadable = {
      get metadata(): any {
        throw new Error("the project was read")
      },
      devMetadata: null,
      projectDir: "/nonexistent",
    }
    const scan = vi.fn(() => Promise.reject(new Error("the app was read")))
    await expect(warnAboutUpdaterSettings(unreadable, false, scan)).resolves.toBeUndefined()
    expect(scan).not.toHaveBeenCalled()
  })

  test("an app.asar that cannot be read does not fail the build", async ({ expect, tmpDir }) => {
    const corrupt = path.join(await tmpDir.getTempDir({ prefix: "cross-origin-headers-corrupt" }), "resources")
    await outputFile(path.join(corrupt, "app.asar"), "not an asar archive")
    await expect(warn(await createProject(tmpDir), corrupt)).resolves.toBeUndefined()
  })
})

describe("the scan of the packed app", () => {
  test.for([
    ["an assignment", "main.js", assignment],
    ["a minified assignment", "dist/main.cjs", 'e.crossOriginHeaders=()=>[],e.checkForUpdates();var s="a/b"'],
    ["an ES module", "main.mjs", 'import { autoUpdater } from "electron-updater"\nautoUpdater.crossOriginHeaders = function () { return [] }'],
    // a file without electron-updater's code: any mention counts
    ["a mention", "main.js", 'autoUpdater["crossOriginHeaders"] = () => []\n'],
    // also in app code that handles electron-updater's error code
    [
      "a mention in a file that handles ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED",
      "main.js",
      'autoUpdater["crossOriginHeaders"] = () => []\nautoUpdater.on("error", err => { if (err.code === "ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED") log(err) })\n',
    ],
  ])("finds %s in the app directory", async ([, file, code], { expect, tmpDir }) => {
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "package.json": "{}", [file]: code }))).toBe(true)
  })

  // electron-updater's own mentions of the property, as a bundler writes them into the app's JavaScript: formatted (tsc, esbuild) and minified (esbuild)
  const bundledUpdater =
    'throw newError(`${subject} requires autoUpdater.crossOriginHeaders: set \\`autoUpdater.crossOriginHeaders = () => []\\` to send none of them.`, "ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED");\n' +
    "class AppUpdater {\n" +
    "  constructor() {\n" +
    "    /**\n" +
    "     * @example autoUpdater.crossOriginHeaders = () => [] // none of them\n" +
    "     */\n" +
    "    this.crossOriginHeaders = null;\n" +
    "    // autoUpdater.crossOriginHeaders = () => [] in a line comment\n" +
    "    this.crossOriginHeaderPolicy = createCrossOriginHeaderPolicy(() => this.crossOriginHeaders);\n" +
    "  }\n" +
    "  check() {\n" +
    '    if (typeof this.crossOriginHeaders === "function") {\n' +
    "      return HttpExecutor.crossOriginHeaders(headers, ownHeaders, hop, this.crossOriginHeaderPolicy);\n" +
    "    }\n" +
    "  }\n" +
    "}\n"
  const minifiedBundledUpdater =
    'function Ma(n){return _(`${n} requires autoUpdater.crossOriginHeaders: set \\`autoUpdater.crossOriginHeaders = () => []\\` to send none of them.`,"ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED")}' +
    'var Ua=class{constructor(){this.requestHeaders=null,this.crossOriginHeaders=null,this.feedOrigin=null}check(e){if(typeof this.crossOriginHeaders=="function")return null;return We.crossOriginHeaders(e,s,o)}};'

  test.for([
    ["formatted", bundledUpdater, "\nautoUpdater.crossOriginHeaders = () => [];\n"],
    ["minified", minifiedBundledUpdater, "e.autoUpdater.crossOriginHeaders=()=>[],e.autoUpdater.checkForUpdates();"],
  ])("in a %s file that bundles electron-updater, finds only an assignment of the app", async ([, updater, appAssignment], { expect, tmpDir }) => {
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": updater }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAsar(tmpDir, { "dist/main.js": updater }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": updater + appAssignment }))).toBe(true)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": appAssignment + updater }))).toBe(true)
    // the app sets it in another file than the bundle
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": updater, "dist/updates.js": 'autoUpdater["crossOriginHeaders"] = () => []' }))).toBe(
      true
    )
    // a comment line at the start of the file
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": `// ${assignment}${updater}` }))).toBe(false)
  })

  test("in a file that bundles electron-updater, does not count a commented-out assignment after an escaped newline in the comment", async ({ expect, tmpDir }) => {
    // a line comment and a JSDoc line, as rollup and webpack development builds keep them
    for (const comment of [
      '// console.log("checking\\n"); autoUpdater.crossOriginHeaders = () => []\n',
      '/**\n * e.g. "init\\nautoUpdater.crossOriginHeaders = () => []"\n */\n',
    ]) {
      expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": bundledUpdater + comment })), comment).toBe(false)
    }
  })

  test("in a file that bundles electron-updater, does not count an assignment in a block comment line or an arrow after the property", async ({ expect, tmpDir }) => {
    for (const code of ["/* autoUpdater.crossOriginHeaders = () => [] */\n", 'console.log("autoUpdater.crossOriginHeaders => [] is not set")\n']) {
      expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": bundledUpdater + code })), code).toBe(false)
    }
  })

  // the packed tree is not trusted: a file on one line with many matches that are skipped (here after a backtick) must not hang the build
  test("in a file that bundles electron-updater, scans one long line of skipped matches in linear time", async ({ expect, tmpDir }) => {
    const resourcesDir = await createAppDir(tmpDir, { "dist/main.js": `${minifiedBundledUpdater}${"`.crossOriginHeaders=1".repeat(40_000)}` })
    const start = performance.now()
    expect(await findCrossOriginHeadersMention(resourcesDir)).toBe(false)
    // about a minute with a rescan of the line for each match, a few milliseconds without
    expect(performance.now() - start).toBeLessThan(5000)
  })

  // a bundler that puts each package of node_modules in its own chunk (webpack splitChunks, Vite or rollup manualChunks) writes
  // builder-util-runtime, which defines HttpExecutor.crossOriginHeaders, to another file than electron-updater
  test("in a chunk that holds only builder-util-runtime, finds only an assignment of the app", async ({ expect, tmpDir }) => {
    const chunk =
      "var We=class{static crossOriginHeaders(e,t,n,r){return n.from.origin===n.to.origin?e:r(e,t,n)}redirect(e){e.headers=We.crossOriginHeaders(e.headers,e.own,e.hop,e.policy)}};"
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/vendor.js": chunk, "dist/main.js": minifiedBundledUpdater }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/vendor.js": chunk, "dist/main.js": 'autoUpdater["crossOriginHeaders"] = () => []' }))).toBe(true)
  })

  // compiled to ES5, builder-util-runtime defines its static HttpExecutor.crossOriginHeaders as an assignment of a function expression; as
  // TypeScript (target ES5), Babel (preset-env loose) and terser (ecma 5) write it, and an app that sets the property to a function expression
  const es5Definitions = [
    [
      "TypeScript",
      "    HttpExecutor.crossOriginHeaders = function (headers, ownHeaders, hop, crossOriginHeaderPolicy) {\n" +
        "        if (!HttpExecutor.isCrossOriginRedirect(hop.from, hop.to)) {\n            return headers;\n        }\n",
      "\nelectron_updater_1.autoUpdater.crossOriginHeaders = function () { return []; };\n",
    ],
    [
      "Babel loose",
      "  HttpExecutor.crossOriginHeaders = function crossOriginHeaders(headers, ownHeaders, hop, crossOriginHeaderPolicy) {\n" +
        "    if (!HttpExecutor.isCrossOriginRedirect(hop.from, hop.to)) {\n      return headers;\n    }\n",
      "\n_electronUpdater.autoUpdater.crossOriginHeaders = function (headerNames, hop) {\n  return [];\n};\n",
    ],
    [
      "terser",
      'configureRequestOptionsFromUrl(t,s)},e.crossOriginHeaders=function(t,r,n,o){if(!e.isCrossOriginRedirect(n.from,n.to))return t;var a=function(e){return"host"!==e.toLowerCase()}',
      ";n.autoUpdater.crossOriginHeaders=function(e,t){return[]},n.autoUpdater.checkForUpdates();",
    ],
  ] as const

  test.for(es5Definitions)(
    "in a file that bundles builder-util-runtime compiled to ES5 by %s, finds only an assignment of the app",
    async ([, definition, appAssignment], { expect, tmpDir }) => {
      const es5Updater = `n.crossOriginHeaders=null;${definition}return HttpExecutor.crossOriginHeaders(headers, ownHeaders, hop, policy);\n`
      expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": es5Updater }))).toBe(false)
      expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": es5Updater + appAssignment }))).toBe(true)
      expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": appAssignment + es5Updater }))).toBe(true)
    }
  )

  // logical assignments of the app: `??=` and `||=` set the property while it is unset (electron-updater initializes it to null), `&&=` only
  // replaces a value it already has, so an app that only uses `&&=` still gets the warning
  const logicalAssignments = [
    ["formatted", bundledUpdater, (operator: string) => `\nautoUpdater.crossOriginHeaders ${operator} () => [];\n`],
    ["minified", minifiedBundledUpdater, (operator: string) => `e.autoUpdater.crossOriginHeaders${operator}()=>[],e.autoUpdater.checkForUpdates();`],
  ] as const

  test.for(logicalAssignments)(
    "in a %s file that bundles electron-updater, finds an assignment of the app with ??= or ||=",
    async ([, updater, appAssignment], { expect, tmpDir }) => {
      for (const operator of ["??=", "||="]) {
        expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": updater + appAssignment(operator) })), operator).toBe(true)
      }
    }
  )

  test.for(logicalAssignments)(
    "in a %s file that bundles electron-updater, does not count an assignment of the app with &&=",
    async ([, updater, appAssignment], { expect, tmpDir }) => {
      expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": updater + appAssignment("&&=") }))).toBe(false)
    }
  )

  // a webpack eval bundle (devtool: "eval", webpack's default in development mode) holds each module as a JavaScript string: all on one
  // line, with escaped newlines (\n) between the lines of the code, and an escaped tab (\t) for each tab of their indentation
  const evalModule = (code: string) =>
    `/*!*** ./node_modules/electron-updater/dist/AppUpdater.js ***!*/\n((__unused_webpack_module, __webpack_exports__, __webpack_require__) => {\n"use strict";\neval(${JSON.stringify(`{${code}}`)});\n}),\n`

  test("in a webpack eval bundle that holds the bundled electron-updater as a string, finds only an assignment of the app", async ({ expect, tmpDir }) => {
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": evalModule(bundledUpdater) }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": evalModule(`${bundledUpdater}\nautoUpdater.crossOriginHeaders = () => [];\n`) }))).toBe(
      true
    )
  })

  test("in a webpack eval bundle, does not count a commented-out assignment of the app indented with tabs", async ({ expect, tmpDir }) => {
    const appCode = (statement: string) => `${bundledUpdater}export function setupUpdates() {\n\t${statement}\n\tautoUpdater.checkForUpdatesAndNotify()\n}\n`
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": evalModule(appCode("// autoUpdater.crossOriginHeaders = () => []")) }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": evalModule(appCode("autoUpdater.crossOriginHeaders = () => []")) }))).toBe(true)
  })

  // a source map's `names` hold the property's name wherever the bundled electron-updater's code has it, also in a map without `sourcesContent`
  // (webpack's nosources-* devtools, terser's default), and its `sourcesContent` holds the bundled code as a JSON string
  const sourceMap = (fields: Record<string, Array<string>>) =>
    JSON.stringify({ version: 3, file: "main.js", sources: ["../node_modules/electron-updater/dist/AppUpdater.js"], mappings: "AAAA", ...fields })

  test("does not count a source map, only the file it maps", async ({ expect, tmpDir }) => {
    const namesOnly = sourceMap({ names: ["autoUpdater", "crossOriginHeaders"] })
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": minifiedBundledUpdater, "dist/main.js.map": namesOnly }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { ...noMention, "main.js.map": namesOnly }))).toBe(false)

    // nor does an assignment in its sourcesContent
    const withSources = sourceMap({ names: ["crossOriginHeaders"], sourcesContent: [`${bundledUpdater}\nautoUpdater.crossOriginHeaders = () => [];\n`] })
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": minifiedBundledUpdater, "dist/main.js.map": withSources }))).toBe(false)
    // the bundle that the map maps assigns the property
    const bundle = `${minifiedBundledUpdater}e.autoUpdater.crossOriginHeaders=()=>[],e.autoUpdater.checkForUpdates();`
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": bundle, "dist/main.js.map": withSources }))).toBe(true)
  })

  test("in a file that bundles electron-updater, does not count an Object.assign of the property, but counts an assignment to a variable", async ({ expect, tmpDir }) => {
    // the warning says to confirm another way of setting it
    expect(
      await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": `${bundledUpdater}Object.assign(autoUpdater, { crossOriginHeaders: () => [] })\n` }))
    ).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": `${minifiedBundledUpdater}t.crossOriginHeaders=r;` }))).toBe(true)
  })

  // the fixtures above copy electron-updater's text: its real sources must keep the scan quiet until the app assigns the property, in one
  // bundle and with each package in its own chunk, also compiled to ES5
  test.for([
    ["", (code: string) => code],
    [" compiled to ES5", (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES5, module: ts.ModuleKind.CommonJS } }).outputText],
  ] as const)("in the sources of electron-updater and builder-util-runtime%s, finds only an assignment of the app", async ([, compile], { expect, tmpDir }) => {
    const sources: Record<string, string> = {}
    for (const pkg of ["electron-updater", "builder-util-runtime"]) {
      const srcDir = path.join(PACKAGES_DIR, pkg, "src")
      const files = (await readdir(srcDir, { recursive: true })).filter(it => it.endsWith(".ts")).sort()
      sources[pkg] = (await Promise.all(files.map(async file => compile(await readFile(path.join(srcDir, file), "utf8"))))).join("\n")
    }
    const updater = Object.values(sources).join("\n")
    expect(updater).toContain("ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED")
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": updater }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/main.js": `${updater}\nautoUpdater.crossOriginHeaders = () => []\n` }))).toBe(true)
    for (const [pkg, chunk] of Object.entries(sources)) {
      expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "dist/chunk.js": chunk })), pkg).toBe(false)
    }
  })

  test("finds no mention in an app directory without one, inside node_modules or in a file over the size limit", async ({ expect, tmpDir }) => {
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, noMention))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "main.js": "", "node_modules/updater-wrapper/index.js": assignment }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "main.js": "", "dist/data.js": assignment + " ".repeat(20 * 1024 * 1024) }))).toBe(false)
    // under the limit, the same file counts
    expect(await findCrossOriginHeadersMention(await createAppDir(tmpDir, { "main.js": "", "dist/data.js": assignment + " ".repeat(1024) }))).toBe(true)
  })

  test("does not follow a symlink in the app directory", async ({ expect, tmpDir }) => {
    const outside = await tmpDir.getTempDir({ prefix: "cross-origin-headers-outside" })
    await outputFile(path.join(outside, "main.js"), assignment)
    const resourcesDir = await createAppDir(tmpDir, { "package.json": "{}" })
    await symlink(path.join(outside, "main.js"), path.join(resourcesDir, "app", "main.js"))
    expect(await findCrossOriginHeadersMention(resourcesDir)).toBe(false)
  })

  test("reads app.asar and its unpacked files, but not its node_modules or files over the size limit", async ({ expect, tmpDir }) => {
    expect(await findCrossOriginHeadersMention(await createAsar(tmpDir, { "dist/main.js": assignment }))).toBe(true)
    expect(await findCrossOriginHeadersMention(await createAsar(tmpDir, { "main.js": "", "unpacked/main.js": assignment }, "**/unpacked/**"))).toBe(true)
    expect(await findCrossOriginHeadersMention(await createAsar(tmpDir, noMention))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAsar(tmpDir, { "main.js": "", "node_modules/wrapper/index.js": assignment }))).toBe(false)
    expect(await findCrossOriginHeadersMention(await createAsar(tmpDir, { "main.js": "", "dist/data.js": assignment + " ".repeat(20 * 1024 * 1024) }))).toBe(false)
  })

  test("does not follow an unpacked file of app.asar that is a symlink", async ({ expect, tmpDir }) => {
    const outside = await tmpDir.getTempDir({ prefix: "cross-origin-headers-outside" })
    await outputFile(path.join(outside, "main.js"), assignment)
    const resourcesDir = await createAsar(tmpDir, { "main.js": "", "unpacked/main.js": "// placeholder\n" }, "**/unpacked/**")
    const unpacked = path.join(resourcesDir, "app.asar.unpacked", "unpacked", "main.js")
    await symlink(path.join(outside, "main.js"), `${unpacked}.link`)
    await rename(`${unpacked}.link`, unpacked)
    expect(await findCrossOriginHeadersMention(resourcesDir)).toBe(false)
  })

  test("skips an unpacked file of app.asar that is missing from app.asar.unpacked", async ({ expect, tmpDir }) => {
    const resourcesDir = await createAsar(tmpDir, { "main.js": assignment, "unpacked/data.js": "" }, "**/unpacked/**")
    await rm(path.join(resourcesDir, "app.asar.unpacked", "unpacked", "data.js"))
    expect(await findCrossOriginHeadersMention(resourcesDir)).toBe(true)
  })

  test("null when the resources hold no app to scan; rejects when app.asar cannot be read", async ({ expect, tmpDir }) => {
    expect(await findCrossOriginHeadersMention(path.join(await tmpDir.getTempDir({ prefix: "cross-origin-headers-empty" }), "resources"))).toBeNull()

    const corrupt = path.join(await tmpDir.getTempDir({ prefix: "cross-origin-headers-corrupt" }), "resources")
    await outputFile(path.join(corrupt, "app.asar"), "not an asar archive")
    await expect(findCrossOriginHeadersMention(corrupt)).rejects.toThrow()
  })
})

describe("which apps are checked", () => {
  async function mayRequire(tmpDir: TmpDir, options: ProjectOptions) {
    const { metadata, devMetadata, projectDir } = await createProject(tmpDir, options)
    const updater = findAppElectronUpdater(metadata, devMetadata, projectDir)
    return updater == null ? null : mayRequireCrossOriginHeaders(updater)
  }

  test("an electron-updater in the app's dependencies or devDependencies; not an app without one", async ({ expect, tmpDir }) => {
    expect(await mayRequire(tmpDir, {})).toBe(true)
    expect(await mayRequire(tmpDir, { dependencies: { "electron-updater": "^7.0.0" }, devDependencies: {} })).toBe(true)
    expect(await mayRequire(tmpDir, { installed: null, devDependencies: { electron: "^30.0.0" } })).toBeNull()
  })

  test("not an electron-updater that predates the property", async ({ expect, tmpDir }) => {
    expect(await mayRequire(tmpDir, { installed: "6.8.11" })).toBe(false)
    expect(await mayRequire(tmpDir, { installed: "7.0.0-alpha.13" })).toBe(false)
    expect(await mayRequire(tmpDir, { installed: "7.0.0-alpha.14" })).toBe(true)
    // not installed: the declared range decides
    expect(await mayRequire(tmpDir, { installed: null, devDependencies: { "electron-updater": "^6.8.0" } })).toBe(false)
    expect(await mayRequire(tmpDir, { installed: null, devDependencies: { "electron-updater": ">=6.8.0" } })).toBe(true)
  })

  test("an electron-updater whose version cannot be read may require it", async ({ expect, tmpDir }) => {
    expect(await mayRequire(tmpDir, { installed: null, devDependencies: { "electron-updater": "catalog:" } })).toBe(true)
    expect(await mayRequire(tmpDir, { installed: null, devDependencies: { "electron-updater": "latest" } })).toBe(true)
  })
})

describe("during the build", () => {
  function createManager(project: Awaited<ReturnType<typeof createProject>>, publish: "always" | "never" = "never") {
    let onAfterPack: (event: any) => Promise<void> = () => Promise.resolve()
    const packager = {
      ...project,
      onTargetsCreated: () => undefined,
      onAfterPack: (handler: (event: any) => Promise<void>) => {
        onAfterPack = handler
      },
      onArtifactCreated: () => undefined,
    }
    new PublishManager(packager as any, { publish }, new CancellationToken())
    return (event: any) => onAfterPack(event)
  }

  function makePlatformPackager(publish: any, platform = Platform.LINUX) {
    return {
      platform,
      platformOptions: {},
      config: publish === undefined ? {} : { publish },
      appInfo: { version: "1.0.0", updaterCacheDirName: "test-app", channel: null },
      buildResourcesDir: __dirname,
      cancellationToken: new CancellationToken(),
      repositoryInfo: Promise.resolve(null),
      expandMacro: (value: string) => value,
      getResourcesDir: (dir: string) => path.join(dir, "resources"),
      requireUpdateSigningKeys: () => Promise.resolve([]),
      updateSigningKeys: { value: Promise.resolve([]) },
    }
  }

  async function pack(
    tmpDir: TmpDir,
    afterPack: (event: any) => Promise<void>,
    packager: any,
    arch: Arch,
    mainJs = "autoUpdater.checkForUpdates()\n",
    targets: Array<{ name: string; options: any }> = [{ name: "AppImage", options: null }]
  ) {
    const appOutDir = path.dirname(await createAppDir(tmpDir, { "main.js": mainJs }))
    await writeFile(path.join(appOutDir, "resources", "app", "package.json"), "{}")
    await afterPack({
      packager,
      electronPlatformName: packager.platform.nodeName,
      arch,
      appOutDir,
      outDir: appOutDir,
      targets: targets.map(it => ({ ...it, writesUpdateInfo: true })),
    })
    return pathExists(path.join(appOutDir, "resources", "app-update.yml"))
  }

  test("warns once per process, however many builds and archs it packs", async ({ expect, tmpDir }) => {
    const crossOriginWarnings = spyWarnings()
    const packager = makePlatformPackager({ provider: "generic", url: "https://example.com/updates" })
    for (let build = 0; build < 2; build++) {
      const afterPack = createManager(await createProject(tmpDir))
      for (const arch of [Arch.x64, Arch.arm64, Arch.armv7l]) {
        expect(await pack(tmpDir, afterPack, packager, arch)).toBe(true)
      }
    }
    expect(crossOriginWarnings()).toHaveLength(1)
  })

  test("scans only the first pack of a platform: every arch ships the same app code", async ({ expect, tmpDir }) => {
    const crossOriginWarnings = spyWarnings()
    const afterPack = createManager(await createProject(tmpDir))
    const packager = makePlatformPackager({ provider: "generic", url: "https://example.com/updates" })
    expect(await pack(tmpDir, afterPack, packager, Arch.x64, assignment)).toBe(true)
    expect(await pack(tmpDir, afterPack, packager, Arch.arm64)).toBe(true)
    expect(crossOriginWarnings()).toHaveLength(0)
  })

  test("no warning for a build that writes no app-update.yml", async ({ expect, tmpDir }) => {
    const crossOriginWarnings = spyWarnings()
    const afterPack = createManager(await createProject(tmpDir))
    expect(await pack(tmpDir, afterPack, makePlatformPackager(null), Arch.x64)).toBe(false)
    expect(crossOriginWarnings()).toHaveLength(0)
  })

  test("warns about allowUnverifiedLinuxPackages = false only for a pack with an rpm target that writes update info", async ({ expect, tmpDir }) => {
    const linuxPackagesWarnings = spyLinuxPackagesWarnings()
    const packager = makePlatformPackager({ provider: "generic", url: "https://example.com/updates" })
    const project = await createProject(tmpDir, { installed: "7.0.0-alpha.5" })
    const disallowed = "autoUpdater.allowUnverifiedLinuxPackages = false\n"
    expect(await pack(tmpDir, createManager(project), packager, Arch.x64, disallowed)).toBe(true)
    // an rpm target whose own publish is null writes no update info, though the AppImage of the pack does
    const rpmWithoutUpdateInfo = [
      { name: "AppImage", options: null },
      { name: "rpm", options: { publish: null } },
    ]
    expect(await pack(tmpDir, createManager(project), packager, Arch.x64, disallowed, rpmWithoutUpdateInfo)).toBe(true)
    expect(linuxPackagesWarnings()).toHaveLength(0)
    // a later rpm pack of a build is checked, though its first pack was not
    const afterPack = createManager(project)
    expect(await pack(tmpDir, afterPack, packager, Arch.x64, disallowed)).toBe(true)
    expect(await pack(tmpDir, afterPack, packager, Arch.arm64, disallowed, [{ name: "rpm", options: null }])).toBe(true)
    expect(linuxPackagesWarnings()).toHaveLength(1)
  })

  test("scans each platform's own files: an rpm pack does not reuse the scan of the build's mac pack", async ({ expect, tmpDir }) => {
    const linuxPackagesWarnings = spyLinuxPackagesWarnings()
    const publish = { provider: "generic", url: "https://example.com/updates" }
    const afterPack = createManager(await createProject(tmpDir))
    // only the Linux files (e.g. linux.files) set it
    expect(await pack(tmpDir, afterPack, makePlatformPackager(publish, Platform.MAC), Arch.arm64, assignment, [{ name: "zip", options: null }])).toBe(true)
    expect(linuxPackagesWarnings()).toHaveLength(0)
    const disallowed = assignment + "autoUpdater.allowUnverifiedLinuxPackages = false\n"
    expect(await pack(tmpDir, afterPack, makePlatformPackager(publish), Arch.x64, disallowed, [{ name: "rpm", options: null }])).toBe(true)
    expect(linuxPackagesWarnings()).toHaveLength(1)
  })
})

describe("allowUnverifiedLinuxPackages = false", () => {
  const disallowed = "autoUpdater.allowUnverifiedLinuxPackages = false\n"
  const mentions = (disallowsUnverifiedLinuxPackages: boolean): UpdaterSettingsMentions => ({ crossOriginHeaders: true, disallowsUnverifiedLinuxPackages })

  test.for([
    ["a formatted assignment", "main.js", disallowed, true],
    ["a minified assignment", "dist/main.cjs", "e.allowUnverifiedLinuxPackages=!1,e.checkForUpdates()", true],
    // electron-updater's own log messages, in an app that bundles it
    ["a bundled electron-updater", "dist/main.js", 'this.allowUnverifiedLinuxPackages = true;\nlog.info("verification enforced (allowUnverifiedLinuxPackages=false).")', false],
    ["no assignment", "main.js", assignment, false],
  ] as const)("the scan finds %s: %s", async ([, file, code, found], { expect, tmpDir }) => {
    expect((await findUpdaterSettingsMentions(await createAppDir(tmpDir, { [file]: code })))?.disallowsUnverifiedLinuxPackages).toBe(found)
  })

  test("the scan looks for both settings in one pass, in app.asar and the app directory, not in node_modules", async ({ expect, tmpDir }) => {
    const both = { crossOriginHeaders: true, disallowsUnverifiedLinuxPackages: true }
    // found in separate files, in either order: the scan does not stop at the first setting it finds
    expect(await findUpdaterSettingsMentions(await createAsar(tmpDir, { "a.js": assignment, "b.js": disallowed }))).toEqual(both)
    expect(await findUpdaterSettingsMentions(await createAsar(tmpDir, { "a.js": disallowed, "b.js": assignment }))).toEqual(both)
    expect(await findUpdaterSettingsMentions(await createAppDir(tmpDir, { "a.js": assignment, "dist/b.js": disallowed }))).toEqual(both)
    expect(await findUpdaterSettingsMentions(await createAppDir(tmpDir, { "a.js": disallowed, "dist/b.js": assignment }))).toEqual(both)
    expect(await findUpdaterSettingsMentions(await createAsar(tmpDir, { "main.js": assignment, "node_modules/wrapper/index.js": disallowed }))).toEqual({
      crossOriginHeaders: true,
      disallowsUnverifiedLinuxPackages: false,
    })
  })

  test("an electron-updater that has the property, or whose version cannot be read, may honor it", async ({ expect, tmpDir }) => {
    async function maySupport(options: ProjectOptions) {
      const { metadata, devMetadata, projectDir } = await createProject(tmpDir, options)
      const updater = findAppElectronUpdater(metadata, devMetadata, projectDir)
      return updater == null ? null : maySupportAllowUnverifiedLinuxPackages(updater)
    }
    expect(await maySupport({ installed: "6.8.11" })).toBe(false)
    expect(await maySupport({ installed: "7.0.0-alpha.4" })).toBe(false)
    expect(await maySupport({ installed: "7.0.0-alpha.5" })).toBe(true)
    expect(await maySupport({ installed: "7.0.0" })).toBe(true)
    expect(await maySupport({ installed: null, devDependencies: { "electron-updater": "^6.8.0" } })).toBe(false)
    expect(await maySupport({ installed: null, devDependencies: { "electron-updater": "catalog:" } })).toBe(true)
  })

  test("the app is scanned for it only for a pack with an rpm update and an electron-updater that may honor it", async ({ expect, tmpDir }) => {
    // electron-updater 7.0.0-alpha.5 predates crossOriginHeaders, so only this setting is checked
    const project = await createProject(tmpDir, { installed: "7.0.0-alpha.5" })
    const scan = vi.fn(() => Promise.resolve(mentions(false)))
    await warnAboutUpdaterSettings(project, false, scan)
    expect(scan).toHaveBeenCalledTimes(0)
    await warnAboutUpdaterSettings(await createProject(tmpDir, { installed: "7.0.0-alpha.4" }), true, scan)
    expect(scan).toHaveBeenCalledTimes(0)
    await warnAboutUpdaterSettings(project, true, scan)
    expect(scan).toHaveBeenCalledTimes(1)
  })

  test("warns once per process when the app sets it, so later packs are not scanned again", async ({ expect, tmpDir }) => {
    spyLinuxPackagesWarnings()
    const project = await createProject(tmpDir, { installed: "7.0.0-alpha.5" })
    const scan = vi.fn(() => Promise.resolve(mentions(false)))
    // not set: no warning, so the next rpm pack is scanned again
    await warnAboutUpdaterSettings(project, true, scan)
    await warnAboutUpdaterSettings(project, true, scan)
    expect(scan).toHaveBeenCalledTimes(2)
    scan.mockImplementation(() => Promise.resolve(mentions(true)))
    await warnAboutUpdaterSettings(project, true, scan)
    await warnAboutUpdaterSettings(project, true, scan)
    expect(scan).toHaveBeenCalledTimes(3)
  })

  test("a pack without an rpm update does not give the warning, though the scan for crossOriginHeaders finds the assignment", async ({ expect, tmpDir }) => {
    spyWarnings()
    const scan = vi.fn(() => Promise.resolve(mentions(true)))
    await warnAboutUpdaterSettings(await createProject(tmpDir), false, scan)
    expect(scan).toHaveBeenCalledTimes(1)
    // the warning was not given, so a later rpm pack is checked (7.0.0-alpha.5 predates crossOriginHeaders: only this setting is)
    await warnAboutUpdaterSettings(await createProject(tmpDir, { installed: "7.0.0-alpha.5" }), true, scan)
    expect(scan).toHaveBeenCalledTimes(2)
  })

  test("the warning says how to sign the packages and the manifest, and links the docs", async ({ expect, tmpDir }) => {
    const linuxPackagesWarnings = spyLinuxPackagesWarnings()
    await warn(await createProject(tmpDir), await createAppDir(tmpDir, { "main.js": assignment + disallowed }), true)
    expect(linuxPackagesWarnings()).toHaveLength(1)
    const [fields, message] = linuxPackagesWarnings()[0] as unknown as [Record<string, string>, string]
    const linuxDocs = "https://www.electron.build/docs/features/auto-update#allowunverifiedlinuxpackages"
    expect(message).toContain("the app sets autoUpdater.allowUnverifiedLinuxPackages = false")
    expect(message).toContain("electron-builder does not sign Linux packages")
    expect(fields.solution).toContain("sign the .rpm files separately after the build")
    expect(fields.solution).toContain("regenerate the sha512 and size of each signed file in the Linux update manifest (latest-linux*.yml) and sign the manifest again")
    expect(fields.solution).toContain("electron-builder sign-update-manifest --rehash")
    expect(fields.solution).toContain("https://www.electron.build/docs/features/signed-update-manifests#re-signing-after-a-file-changed")
    expect(fields.solution).toContain("electron-builder verify")
    expect(message.endsWith(` See ${linuxDocs}`)).toBe(true)
    expect(`${message} ${fields.solution}`.replace(linuxDocs, "")).not.toMatch(/electron-updater \d|electron-builder \d|\bv\d\d|\b(now|no longer)\b/i)
  })
})
