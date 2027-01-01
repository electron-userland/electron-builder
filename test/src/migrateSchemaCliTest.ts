import { log } from "builder-util"
import { promises as fs } from "fs"
import { createRequire } from "node:module"
import * as path from "path"
import { vi } from "vitest"
import { MANUAL_STEPS, migrateSchema, parentConfigWarnings, quoteShellArgument, TYPESCRIPT_COMPILER_API_NOT_FOUND } from "../../packages/electron-builder/src/cli/migrate-schema"
import { loadTypeScript } from "../../packages/electron-builder/src/cli/migrate-schema-programmatic"

// The seam for a project without the TypeScript 5 or 6 compiler API: loadTypeScript is the real one unless a test overrides it.
vi.mock("../../packages/electron-builder/src/cli/migrate-schema-programmatic", async importOriginal => {
  const actual = await importOriginal<typeof import("../../packages/electron-builder/src/cli/migrate-schema-programmatic")>()
  return { ...actual, loadTypeScript: vi.fn(actual.loadTypeScript) }
})

test("without the TypeScript compiler API, a JS/TS config is left as it is for the manual steps", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const source = `module.exports = { npmRebuild: true }\n`
  await fs.writeFile(path.join(projectDir, "electron-builder.cjs"), source)
  vi.mocked(loadTypeScript).mockReturnValueOnce(null)
  await migrateSchema({ "project-dir": projectDir })
  expect(loadTypeScript).toHaveBeenLastCalledWith(projectDir)
  expect(await fs.readFile(path.join(projectDir, "electron-builder.cjs"), "utf8")).toBe(source)
  // TypeScript 7 has no compiler API; @typescript/typescript6 provides the TypeScript 6 one next to it
  expect(TYPESCRIPT_COMPILER_API_NOT_FOUND).toContain("`npm i -D @typescript/typescript6`")
  expect(TYPESCRIPT_COMPILER_API_NOT_FOUND).toContain("found neither in the project nor where electron-builder is installed")
})

// An electron-builder run with npx, or installed globally, has no TypeScript next to it.
test("a JS/TS config and the JS/TS config it extends are read with the TypeScript compiler API of the project", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.getTempDir({ prefix: "migrate-schema-cli" })
  await fs.mkdir(path.join(projectDir, "node_modules", "typescript"), { recursive: true })
  // the TypeScript of this repository, recording the files it parses
  await fs.writeFile(
    path.join(projectDir, "node_modules", "typescript", "index.js"),
    `const ts = require(${JSON.stringify(createRequire(import.meta.url).resolve("typescript"))})\n` +
      "const parsed = []\n" +
      "module.exports = Object.create(ts, { parsed: { value: parsed }, createSourceFile: { value: (fileName, ...rest) => (parsed.push(fileName), ts.createSourceFile(fileName, ...rest)) } })\n"
  )
  await fs.writeFile(path.join(projectDir, "electron-builder.cjs"), `module.exports = { extends: "./base.cjs", npmRebuild: true }\n`)
  await fs.writeFile(path.join(projectDir, "base.cjs"), `module.exports = { nodeGypRebuild: true }\n`)
  await migrateSchema({ "project-dir": projectDir, "dry-run": true })
  expect(loadTypeScript(projectDir).parsed).toEqual([path.join(projectDir, "electron-builder.cjs"), path.join(projectDir, "base.cjs")])
})

test("the manual steps invert npmSkipBuildFromSource and list every key the migration removes", ({ expect }) => {
  expect(MANUAL_STEPS).toEqual(
    expect.arrayContaining([
      "• Replace npmSkipBuildFromSource with buildDependenciesFromSource, inverting the value (npmSkipBuildFromSource: true → buildDependenciesFromSource: false)",
      "• Remove win.signExecutable and win.signAndEditExecutable; where either was false, set win.sign: false (resource editing always runs in v27)",
      "• Remove disableDefaultIgnoredFiles (root and mac/mas/masDev/win/linux); include a default-excluded file with an explicit fileOptions.files glob instead",
      "• Remove mac/mas/masDev sign: null (in v27 it skips signing), except in a mas/masDev section that inherits a custom signer: there, replace it with sign: {}, which signs with the standard signer; remove the null values of type, provisioningProfile, binaries, signIgnore, singleArchFiles and x64ArchFiles",
      // a sign object of a mas / masDev section replaces the custom signer it inherits
      "• In a mas/masDev section without a sign of its own that inherits a custom signer (a string or function mac.sign, or mas.sign for masDev), a sign object replaces that signer for MAS builds: drop the signing fields of the section to keep the custom signer, or move them into its sign to sign with the standard signer",
      // as migrate-schema rewrites them: a non-empty tagNamePrefix is kept, and an empty one takes the choice of vPrefixedTagName
      '• On GitHub publish entries, replace vPrefixedTagName: false with tagNamePrefix: "" and vPrefixedTagName: true with tagNamePrefix: "v" (the default), and where the entry sets a non-empty tagNamePrefix, keep it and remove vPrefixedTagName; an empty tagNamePrefix tags releases without a prefix',
      // a platform asar: true next to a root asarUnpack, without an asarUnpack of its own, needs the copy as well
      "• Copy the root asarUnpack / disableSanityCheckAsar / disableAsarIntegrity (as unpack / disableSanityCheck / disableIntegrity) into the asar of each mac/mas/masDev/win/linux that sets its own asar (true or an object), whether or not it has an asarUnpack: a platform-level asar replaces the root one",
    ])
  )
  expect(MANUAL_STEPS.filter(step => step.includes("npmSkipBuildFromSource"))).toHaveLength(1)
})

// The returned-object tests in migrateProgrammaticSchemaTest cannot see what the CLI prints; a warning dropped on
// the "no-op" path left the user with "already up to date" and a build that then failed on the kept key.
test("JS/TS config with only a warn-only key prints the warning, not 'already up to date'", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const source = `module.exports = { squirrelWindows: { customSquirrelVendorDir: "./vendor" } }\n`
  await fs.writeFile(path.join(projectDir, "electron-builder.cjs"), source)
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  const info = vi.spyOn(log, "info").mockImplementation(() => undefined)
  try {
    await migrateSchema({ "project-dir": projectDir })
    const warned = warn.mock.calls.map(call => call[1] ?? (typeof call[0] === "string" ? call[0] : JSON.stringify(call[0])))
    expect(warned.some(m => m.includes("customSquirrelVendorDir") && m.includes("toolsets.squirrel"))).toBe(true)
    const infos = info.mock.calls.map(call => call[1] ?? (typeof call[0] === "string" ? call[0] : JSON.stringify(call[0])))
    expect(infos.some(m => m.includes("already up to date"))).toBe(false)
    // Warn-only: the file is never rewritten.
    expect(await fs.readFile(path.join(projectDir, "electron-builder.cjs"), "utf8")).toBe(source)
  } finally {
    warn.mockRestore()
    info.mockRestore()
  }
})

test("static config: electronDownload next to an existing electronGet never overwrites it", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const configPath = path.join(projectDir, "electron-builder.json")
  await fs.writeFile(
    configPath,
    JSON.stringify({ appId: "a", electronDownload: { mirror: "https://old/", isVerifyChecksum: false }, electronGet: { mirrorOptions: { mirror: "https://new/" } } }, null, 2)
  )
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  vi.spyOn(log, "info").mockImplementation(() => undefined)
  try {
    await migrateSchema({ "project-dir": projectDir })
    const written = JSON.parse(await fs.readFile(configPath, "utf8"))
    expect(written).toEqual({ appId: "a", electronGet: { mirrorOptions: { mirror: "https://new/" }, unsafelyDisableChecksums: true } })
    expect(warn.mock.calls.some(call => String(call[1]).includes("mirrorOptions.mirror"))).toBe(true)
  } finally {
    vi.restoreAllMocks()
  }
})

function messagesOf(spy: { mock: { calls: any[][] } }): string[] {
  return spy.mock.calls.map(call => call[1] ?? (typeof call[0] === "string" ? call[0] : JSON.stringify(call[0])))
}

// Issue #10273: a config that is only ever passed as `electron-builder --config <name>` is not auto-detected.
test("no config found: names every auto-detected file and hints --config", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  await fs.writeFile(path.join(projectDir, "the.spice.must.flow.cjs"), "module.exports = {}\n")
  const error = vi.spyOn(log, "error").mockImplementation(() => undefined)
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`)
  }) as any)
  try {
    await expect(migrateSchema({ "project-dir": projectDir, "dry-run": true })).rejects.toThrow("process.exit(1)")
    const errors = messagesOf(error)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("electron-builder.{yml,yaml,json,json5,toml,js,cjs,mjs,ts}")
    expect(errors[0]).toContain('"build" key of package.json')
    expect(errors[0]).toContain("electron-builder migrate-schema --config <path>")
  } finally {
    vi.restoreAllMocks()
  }
})

test("missing --config file reports only that file, not the auto-detection hint", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const error = vi.spyOn(log, "error").mockImplementation(() => undefined)
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`)
  }) as any)
  try {
    await expect(migrateSchema({ "project-dir": projectDir, config: "missing.cjs" })).rejects.toThrow("process.exit(1)")
    expect(messagesOf(error)).toEqual(["config file not found"])
  } finally {
    vi.restoreAllMocks()
  }
})

// Issue #10274: customNsisBinary / customNsisResources were removed. A kept key is reported by name, never with its url or checksum.
const SECRET_URL = "https://downloads.example.com/nsisbi.7z?token=s3cr3t-token"
const SECRET_CHECKSUM = "374cfc092fd1bd1898472df627549ecc165b0d6ba88e82deba085673aec95336"

test("custom-named JS config via --config: reports a kept nsis.customNsisBinary without printing its values", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const source = `module.exports = { nsis: { oneClick: false, customNsisBinary: { url: "${SECRET_URL}", checksum: "${SECRET_CHECKSUM}" } } }\n`
  await fs.writeFile(path.join(projectDir, "the.spice.must.flow.cjs"), source)
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  const info = vi.spyOn(log, "info").mockImplementation(() => undefined)
  try {
    await migrateSchema({ "project-dir": projectDir, config: "the.spice.must.flow.cjs" })
    const warned = messagesOf(warn)
    expect(warned.some(m => m.includes("`nsis.customNsisBinary` was replaced by `toolsets.nsis`"))).toBe(true)
    expect(warned.join("\n")).not.toContain(SECRET_URL)
    expect(warned.join("\n")).not.toContain(SECRET_CHECKSUM)
    expect(messagesOf(info).some(m => m.includes("already up to date"))).toBe(false)
    expect(await fs.readFile(path.join(projectDir, "the.spice.must.flow.cjs"), "utf8")).toBe(source)
  } finally {
    vi.restoreAllMocks()
  }
})

test("static config with only a kept key: warns, is not rewritten, and is not 'already up to date'", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const configPath = path.join(projectDir, "electron-builder.json")
  const source = JSON.stringify({ appId: "a", nsisWeb: { customNsisResources: { url: SECRET_URL, checksum: SECRET_CHECKSUM, version: "1" } } }, null, 2)
  await fs.writeFile(configPath, source)
  const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
  const info = vi.spyOn(log, "info").mockImplementation(() => undefined)
  try {
    await migrateSchema({ "project-dir": projectDir })
    const warned = messagesOf(warn)
    expect(warned.some(m => m.includes("`nsisWeb.customNsisResources`"))).toBe(true)
    expect(warned.join("\n")).not.toContain(SECRET_CHECKSUM)
    expect(messagesOf(info).some(m => m.includes("already up to date"))).toBe(false)
    expect(await fs.readFile(configPath, "utf8")).toBe(source)
  } finally {
    vi.restoreAllMocks()
  }
})

// Rewriting the file would drop its comments, on every run.
test("electron-builder.yml whose only v26 options are ones migrate-schema leaves in place is not rewritten", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const configPath = path.join(projectDir, "electron-builder.yml")
  const source = [
    "# kept keys",
    "squirrelWindows:",
    "  customSquirrelVendorDir: ./vendor # vendored Squirrel",
    "win:",
    "  sign:",
    "    type: signtool",
    "  azureSignOptions:",
    "    endpoint: https://e",
    "mac:",
    "  sign: ./sign.js",
    "  hardenedRuntime: true",
    "",
  ].join("\n")
  await fs.writeFile(configPath, source)
  await migrateSchema({ "project-dir": projectDir })
  expect(await fs.readFile(configPath, "utf8")).toBe(source)
})

// The build reads electron-builder.json with json5, so comments and trailing commas are valid there.
test("electron-builder.json with comments and a trailing comma is migrated and written back as plain JSON", async ({ expect, tmpDir }) => {
  const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
  const configPath = path.join(projectDir, "electron-builder.json")
  await fs.writeFile(configPath, '{\n  // app\n  "appId": "x",\n  "files": ["dist/**"],\n}\n')
  await migrateSchema({ "project-dir": projectDir })
  expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual({ appId: "x", fileOptions: { files: ["dist/**"] } })
})

// The build checks the config merged with the files it extends, while migrate-schema rewrites only the config it loads.
describe("parentConfigWarnings", () => {
  const link = "See https://www.electron.build/docs/migration/v26-to-v27#step-1-run-the-automated-migrator"

  test("names a parent config that uses v26 options, with the command that migrates it", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "electron-builder.base.yml"), "mac:\n  identity: Dev\n")
    // the temp directory has no space on CI, but may have one elsewhere
    const command = `electron-builder migrate-schema --config ./electron-builder.base.yml --project-dir ${quoteShellArgument(projectDir)}`
    const expected = `electron-builder.yml extends ./electron-builder.base.yml, which uses v26 options: migrate-schema rewrites only electron-builder.yml. Run \`${command}\` as well. ${link}`
    expect(await parentConfigWarnings(projectDir, "electron-builder.yml", "./electron-builder.base.yml", new Set())).toEqual([expected])
    // a file: entry is the same file
    expect(await parentConfigWarnings(projectDir, "electron-builder.yml", ["file:./electron-builder.base.yml"], new Set())).toEqual([expected])
  })

  test("quotes a file and a project directory with a space in the command", async ({ expect, tmpDir }) => {
    const projectDir = path.join(await tmpDir.createTempDir({ prefix: "migrate-schema-cli" }), "my project")
    await fs.mkdir(projectDir)
    await fs.writeFile(path.join(projectDir, "my base.yml"), "npmRebuild: false\n")
    const quote = (arg: string) => (process.platform === "win32" ? `"${arg}"` : `'${arg}'`)
    const command = `electron-builder migrate-schema --config ${quote("./my base.yml")} --project-dir ${quote(projectDir)}`
    expect(await parentConfigWarnings(projectDir, "electron-builder.yml", "./my base.yml", new Set())).toEqual([
      `electron-builder.yml extends ./my base.yml, which uses v26 options: migrate-schema rewrites only electron-builder.yml. Run \`${command}\` as well. ${link}`,
    ])
  })

  test("leaves out --project-dir when the project is the current directory", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "base.json"), JSON.stringify({ asarUnpack: ["*.node"] }))
    vi.spyOn(process, "cwd").mockReturnValue(projectDir)
    try {
      const warnings = await parentConfigWarnings(projectDir, "electron-builder.yml", "./base.json", new Set())
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("Run `electron-builder migrate-schema --config ./base.json` as well.")
    } finally {
      vi.restoreAllMocks()
    }
  })

  test("an up-to-date parent, the react-cra preset, a package path and a file that does not exist give no warning", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "current.yml"), "mac:\n  sign:\n    identity: Dev\n")
    // the build reads react-cra as its preset, never as a file
    await fs.writeFile(path.join(projectDir, "react-cra"), "module.exports = { mac: { identity: 'Dev' } }\n")
    const extendsValue = ["./current.yml", "react-cra", "some-preset/electron-builder.yml", "./missing.yml", 42]
    expect(await parentConfigWarnings(projectDir, "electron-builder.yml", extendsValue, new Set())).toEqual([])
  })

  test("follows the extends of a parent, naming the file that extends the one with v26 options, and reads each file once", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    const child = path.join(projectDir, "electron-builder.yml")
    await fs.writeFile(path.join(projectDir, "a.yml"), "extends: ./b.yml\nappId: x\n")
    await fs.writeFile(path.join(projectDir, "b.yml"), "extends:\n  - ./a.yml\n  - ./electron-builder.yml\nnpmRebuild: false\n")
    const warnings = await parentConfigWarnings(projectDir, "electron-builder.yml", "./a.yml", new Set([child]))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/^\.\/a\.yml extends \.\/b\.yml, which uses v26 options: migrate-schema rewrites only \.\/a\.yml\./)
  })

  test("follows the extends of a JS/TS parent", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "base.cjs"), `module.exports = { extends: ["./shared.yml"], appId: "x" }\n`)
    await fs.writeFile(path.join(projectDir, "shared.yml"), "mac:\n  identity: Dev\n")
    const warnings = await parentConfigWarnings(projectDir, "electron-builder.yml", "./base.cjs", new Set())
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/^\.\/base\.cjs extends \.\/shared\.yml, which uses v26 options/)
  })

  test("a JS/TS parent is checked with the codemod", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "base.cjs"), `module.exports = { mac: { hardenedRuntime: true } }\n`)
    await fs.writeFile(path.join(projectDir, "current.cjs"), `module.exports = { mac: { sign: { hardenedRuntime: true } } }\n`)
    const warnings = await parentConfigWarnings(projectDir, "electron-builder.yml", ["./base.cjs", "./current.cjs"], new Set())
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("electron-builder.yml extends ./base.cjs, which uses v26 options")
  })

  // migrate-schema leaves the value as it is, so following the advice would change nothing
  test("a valid v27 parent with an empty GitHub tagNamePrefix is not named", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "release.json"), JSON.stringify({ publish: { provider: "github", owner: "a", repo: "b", tagNamePrefix: "" } }))
    await fs.writeFile(path.join(projectDir, "release.cjs"), `module.exports = { publish: { provider: "github", owner: "a", repo: "b", tagNamePrefix: "" } }\n`)
    expect(await parentConfigWarnings(projectDir, "electron-builder.yml", ["./release.json", "./release.cjs"], new Set())).toEqual([])
  })

  // running migrate-schema on such a parent changes nothing; the build names the files a configuration extends when it rejects one of these keys
  test("a parent whose only v26 options are ones migrate-schema leaves in place and reports is not named", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "nsis.json"), JSON.stringify({ nsis: { customNsisBinary: { url: "https://example.com/nsis.7z" } } }))
    await fs.writeFile(path.join(projectDir, "squirrel.json"), JSON.stringify({ squirrelWindows: { customSquirrelVendorDir: "./vendor" } }))
    await fs.writeFile(path.join(projectDir, "squirrel.cjs"), `module.exports = { squirrelWindows: { customSquirrelVendorDir: "./vendor" } }\n`)
    expect(await parentConfigWarnings(projectDir, "electron-builder.yml", ["./nsis.json", "./squirrel.json", "./squirrel.cjs"], new Set())).toEqual([])
  })

  // migrate-schema drops the redundant asar: true, which means the same in v26 and v27
  test("a valid v27 parent with asar: true is not named, unless it has a v26 option too", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "asar.json"), JSON.stringify({ asar: true, nativeModules: { npmRebuild: false } }))
    await fs.writeFile(path.join(projectDir, "asar.cjs"), `module.exports = { asar: true, nativeModules: { npmRebuild: false } }\n`)
    await fs.writeFile(path.join(projectDir, "asar-v26.json"), JSON.stringify({ asar: true, npmRebuild: false }))
    const warnings = await parentConfigWarnings(projectDir, "electron-builder.yml", ["./asar.json", "./asar.cjs", "./asar-v26.json"], new Set())
    expect(warnings.map(it => it.split(",")[0])).toEqual(["electron-builder.yml extends ./asar-v26.json"])
  })

  // In v27, a bare sign: null means "do not sign": following the advice on a v27 parent would turn signing on. A v26 parent's sign: null
  // ("no custom signer") is not named either; the build warns when a sign: null skips signing.
  test("a parent with a bare mac.sign: null is not named", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, "unsigned.json"), JSON.stringify({ mac: { sign: null }, mas: { sign: null } }))
    await fs.writeFile(path.join(projectDir, "unsigned.cjs"), `module.exports = { mac: { sign: null }, masDev: { sign: null } }\n`)
    expect(await parentConfigWarnings(projectDir, "electron-builder.yml", ["./unsigned.json", "./unsigned.cjs"], new Set())).toEqual([])
  })

  // with several configs in one file, each change is labelled with its config and keeps whether it is valid in v27
  test("a JS/TS parent with several configs whose only rewrites are valid in v27 is not named", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    const prelude = `const { build } = require("electron-builder")\n`
    await fs.writeFile(path.join(projectDir, "current.cjs"), `${prelude}module.exports = { asar: true }\nbuild({ config: { mac: { sign: null } } })\n`)
    await fs.writeFile(path.join(projectDir, "v26.cjs"), `${prelude}module.exports = { asar: true }\nbuild({ config: { npmRebuild: false } })\n`)
    const warnings = await parentConfigWarnings(projectDir, "electron-builder.yml", ["./current.cjs", "./v26.cjs"], new Set())
    expect(warnings.map(it => it.split(",")[0])).toEqual(["electron-builder.yml extends ./v26.cjs"])
  })

  test.for([
    ["a file that does not parse", "bad.yml", "mac: [unclosed\n"],
    ["a file that is not an object", "scalar.yml", "just a string\n"],
    ["a JS/TS config the codemod cannot read", "dynamic.cjs", "module.exports = makeConfig()\n"],
  ])("%s is named as unreadable", async ([_name, file, content], { expect, tmpDir }) => {
    const projectDir = await tmpDir.createTempDir({ prefix: "migrate-schema-cli" })
    await fs.writeFile(path.join(projectDir, file), content)
    const warnings = await parentConfigWarnings(projectDir, "electron-builder.yml", `./${file}`, new Set())
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`electron-builder.yml extends ./${file}, which migrate-schema cannot read: run \`electron-builder migrate-schema --config ./${file}`)
  })
})

// The command parentConfigWarnings prints is for the user's shell: cmd.exe and PowerShell on Windows, a POSIX shell elsewhere.
describe("quoteShellArgument", () => {
  test.for([
    ["./electron-builder.base.yml", "./electron-builder.base.yml"],
    ["/home/me/app_1/config@2,x=y:z+%.yml", "/home/me/app_1/config@2,x=y:z+%.yml"],
    ["/home/me/my app", "'/home/me/my app'"],
    ["./$HOME/`id`.yml", "'./$HOME/`id`.yml'"],
    ["./a;b&c|d.yml", "'./a;b&c|d.yml'"],
    ["~/base.yml", "'~/base.yml'"],
    ["./it's.yml", "'./it'\\''s.yml'"],
    ["", "''"],
  ])("%j on Linux and macOS", ([arg, expected], { expect }) => {
    expect(quoteShellArgument(arg, "linux")).toBe(expected)
    expect(quoteShellArgument(arg, "darwin")).toBe(expected)
  })

  test.for([
    ["C:\\Users\\me\\app", "C:\\Users\\me\\app"],
    ["C:\\Users\\RUNNER~1\\app", "C:\\Users\\RUNNER~1\\app"],
    ["C:\\Users\\John Doe\\app", '"C:\\Users\\John Doe\\app"'],
    [".\\a&b.yml", '".\\a&b.yml"'],
    ["", '""'],
  ])("%j on Windows", ([arg, expected], { expect }) => {
    expect(quoteShellArgument(arg, "win32")).toBe(expected)
  })
})
