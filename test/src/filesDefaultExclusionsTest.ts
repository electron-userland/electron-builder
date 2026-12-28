import * as fileMatcher from "app-builder-lib/out/fileMatcher"
import { computeFileSets, getDestinationPath } from "app-builder-lib/out/util/appFileCopier"
import { doMergeConfigs } from "app-builder-lib/out/util/config/config"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterAll } from "vitest"

// `@internal`, so not in the declarations
const { getMainFileMatchers } = fileMatcher as any

const tmpDir = new TmpDir("files-default-exclusions-test")

afterAll(() => tmpDir.cleanup())

const APP_FILES = ["docs/a.md", "main.js", "package.json"]
const DEFAULT_EXCLUDED = [".git/config", "build/icon.png", "dist/linux-unpacked/app", "electron-builder.json", "node_modules/dep/index.js", "package-lock.json"]

/** The files packed for Linux from the app directory with `config`, as paths in the app. */
async function packedFiles(config: any): Promise<Array<string>> {
  const projectDir = await tmpDir.getTempDir({ prefix: "app-files" })
  for (const file of [...APP_FILES, ...DEFAULT_EXCLUDED]) {
    await mkdir(path.dirname(path.join(projectDir, file)), { recursive: true })
    await writeFile(path.join(projectDir, file), file)
  }
  const merged = doMergeConfigs([config])
  const info = { projectDir, buildResourcesDir: "build", isPrepackedAppAsar: false, config: merged, debugLogger: { isEnabled: false } }
  const destination = path.join(projectDir, "packed", "resources", "app")
  const matchers = getMainFileMatchers(projectDir, destination, (it: string) => it, merged.linux ?? {}, { info } as any, path.join(projectDir, "dist"), false)
  const fileSets = await computeFileSets(matchers, null, { info } as any, false)
  const files = fileSets.flatMap(fileSet => fileSet.files.map(it => path.relative(destination, getDestinationPath(it, fileSet)).split(path.sep).join("/")))
  return [...new Set(files)].filter(it => it.includes(".") || it.endsWith("/app")).sort()
}

test.for<[string, any, Array<string>]>([
  ["root patterns only", { files: ["**/*"] }, APP_FILES],
  ["platform patterns only", { linux: { files: ["**/*"] } }, APP_FILES],
  ["root patterns and a platform negation", { files: ["**/*"], linux: { files: ["!nothing"] } }, APP_FILES],
  ["root patterns and a platform inclusion", { files: ["**/*"], linux: { files: ["docs/**"] } }, APP_FILES],
  ["negations in both", { files: ["!nothing"], linux: { files: ["!nothing"] } }, APP_FILES],
  ["root patterns after a FileSet for another directory", { files: [{ from: "docs", to: "manual" }, "**/*"] }, [...APP_FILES, "manual/a.md"]],
  // package.json comes from the platform patterns' matcher
  ["root patterns that name files", { files: ["main.js"], linux: { files: ["docs/**"] } }, APP_FILES],
])("the default exclusions apply to the app directory: %s", async ([, config, expected], { expect }) => {
  expect(await packedFiles(config)).toEqual([...expected].sort())
})

test("a FileSet from a default-excluded directory, or of the app directory to another folder, is packed as it is", async ({ expect }) => {
  const files = ["**/*", { from: "build", to: "build" }, { from: ".", to: "copy", filter: ["package-lock.json"] }]
  expect(await packedFiles({ files, linux: { files: ["!nothing"] } })).toEqual([...APP_FILES, "build/icon.png", "copy/package-lock.json"].sort())
})
