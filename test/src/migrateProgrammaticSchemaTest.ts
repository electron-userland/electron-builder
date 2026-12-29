import { promises as fs } from "fs"
import * as vm from "node:vm"
import * as path from "path"
import type { TmpDir } from "temp-file"
import { describe, expect, test } from "vitest"
import {
  FEED_QUERY_ADVISORY,
  FORCE_CODE_SIGNING_ADVISORY,
  GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY,
  INCLUDE_PDB_CHANGES,
  INSECURE_FEED_ADVISORY,
  includePdbManualStep,
  LINUX_TOOLS_MAC_ADVISORY,
  MAC_ENTITLEMENTS_ADVISORY,
  MAC_NOTARIZE_TRUE_ADVISORY,
  MAS_ENTITLEMENTS_ADVISORY,
  migrateConfig,
  NSIS_PER_MACHINE_UPDATE_ADVISORY,
  NSIS_WEB_ADVISORY,
  pdbFilesPatternsAdvisory,
  PORTABLE_DEBUG_LOGGING_DROPPED,
  WIN_MISSING_PUBLISHER_NAME_ADVISORY,
  WIN_PUBLISHER_NAME_DN_ADVISORY,
  WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY,
} from "../../packages/electron-builder/src/cli/migrate-schema"
import { findTypeScriptCompilerApi, loadTypeScript, migrateProgrammaticSource } from "../../packages/electron-builder/src/cli/migrate-schema-programmatic"

/** Migrates `source`, and fails when the output has an object literal that sets a key twice (only its last value counts). */
function run(source: string, fileName = "electron-builder.ts") {
  const result = migrateProgrammaticSource(source, fileName, process.cwd())
  expect(duplicateKeys(result.code, fileName)).toEqual([])
  return result
}

/** The keys an object literal of `code` sets twice; a getter and a setter of one name count once. */
function duplicateKeys(code: string, fileName: string): string[] {
  const ts: any = loadTypeScript(process.cwd())
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, /\.[cm]?ts$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.JS)
  const duplicates: string[] = []
  const visit = (node: any): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const names = node.properties
        .filter((p: any) => !ts.isGetAccessorDeclaration(p) && !ts.isSetAccessorDeclaration(p) && p.name != null && !ts.isComputedPropertyName(p.name))
        .map((p: any) => p.name.text)
      duplicates.push(...names.filter((name: string, index: number) => names.indexOf(name) !== index))
    }
    node.forEachChild(visit)
  }
  sf.forEachChild(visit)
  return duplicates
}

/** The plain data `module.exports` of CommonJS `code` holds, read as migrateConfig reads a config (a JSON copy, getters evaluated). */
function evalCjs(code: string): Record<string, any> {
  const module = { exports: {} as any }
  vm.runInNewContext(code, { module, exports: module.exports, process: { env: {} } })
  return JSON.parse(JSON.stringify(module.exports))
}

/** Expects the CommonJS `src` to migrate to code that holds what migrateConfig makes of it (a drift check that also reads variables). */
function expectMigratesLikeMigrateConfig(src: string) {
  const result = run(src, "electron-builder.cjs")
  expect(result.status).toBe("migrated")
  expect(evalCjs(result.code)).toEqual(migrateConfig(evalCjs(src)).migrated)
  return result
}

const CONFIG_CHANGES_URL = "https://www.electron.build/docs/migration/v27-config-changes"
const INCLUDE_PDB_LINK = `See ${CONFIG_CHANGES_URL}#includepdb-fileoptionsexcludedexts`
const UNREADABLE_WIN = `win is not an object literal, so migrate-schema cannot read it; if it sets v26 options, move them by hand (signtoolOptions / azureSignOptions into win.sign). See ${CONFIG_CHANGES_URL}#windows-signing-winsign`
const MAC_SECTION_SPREAD = `mac has a spread or computed key, so migrate-schema cannot read the options it adds; if they set v26 options, move them by hand (signing options into mac.sign). See ${CONFIG_CHANGES_URL}#macos-signing-macsign`

/** Advisories for the config object literal `body` exported as CJS (`module.exports = …`) and as ESM/TS (`export default …`), after `prelude`. */
function advisoriesOfBothForms(body: string, prelude = ""): { cjs: string[]; esm: string[] } {
  return {
    cjs: run(`${prelude}module.exports = ${body}\n`, "electron-builder.cjs").advisories,
    esm: run(`${prelude}export default ${body}\n`, "electron-builder.ts").advisories,
  }
}

function expectAdvisories(body: string, expected: string[], prelude = "") {
  expect(advisoriesOfBothForms(body, prelude)).toEqual({ cjs: expected, esm: expected })
}

/** Converts a literal TS AST node into its JS value (no eval); throws on non-literal nodes. */
function literalToValue(ts: any, node: any): any {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))) {
    node = node.expression
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text)
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) {
    return true
  }
  if (node.kind === ts.SyntaxKind.FalseKeyword) {
    return false
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return null
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    return -literalToValue(ts, node.operand)
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((e: any) => literalToValue(ts, e))
  }
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, any> = {}
    for (const p of node.properties) {
      out[p.name.text] = literalToValue(ts, p.initializer)
    }
    return out
  }
  throw new Error(`non-literal node kind ${node.kind}`)
}

/** Parses a pure-literal `module.exports = {...}` source string back into a config object (no eval). */
function objFromCjs(code: string): Record<string, any> {
  const ts: any = loadTypeScript(process.cwd())
  const sf = ts.createSourceFile("c.cjs", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  let objLit: any = null
  const find = (n: any): void => {
    if (objLit == null && ts.isObjectLiteralExpression(n)) {
      objLit = n
    }
    n.forEachChild(find)
  }
  sf.forEachChild(find)
  return literalToValue(ts, objLit)
}

describe("migrateProgrammaticSource — environment", () => {
  test("typescript is resolvable in the test environment", () => {
    expect(loadTypeScript(process.cwd())).not.toBeNull()
  })
})

describe("migrateProgrammaticSource — locate shapes", () => {
  const cases: { name: string; src: string }[] = [
    { name: "export default object", src: `export default {\n  npmRebuild: true,\n}\n` },
    { name: "module.exports object", src: `module.exports = {\n  npmRebuild: true,\n}\n` },
    { name: "exports.default object", src: `exports.default = {\n  npmRebuild: true,\n}\n` },
    { name: "export = object (TS)", src: `export = {\n  npmRebuild: true,\n}\n` },
    { name: "const indirection", src: `const config = {\n  npmRebuild: true,\n}\nexport default config\n` },
    { name: "satisfies Configuration", src: `export default {\n  npmRebuild: true,\n} satisfies Configuration\n` },
    { name: "inline build({ config })", src: `import { build } from "electron-builder"\nawait build({ config: {\n  npmRebuild: true,\n} })\n` },
    { name: "inline build({ config: ident })", src: `import { build } from "electron-builder"\nconst options = {\n  npmRebuild: true,\n}\nbuild({ config: options })\n` },
    { name: "arrow returning object", src: `export default () => ({\n  npmRebuild: true,\n})\n` },
    { name: "function with single return", src: `export default function () {\n  return {\n    npmRebuild: true,\n  }\n}\n` },
  ]

  for (const c of cases) {
    test(`locates and migrates: ${c.name}`, () => {
      const result = run(c.src)
      expect(result.status).toBe("migrated")
      expect(result.code).toMatch(/nativeModules:\s*\{/)
      expect(result.code).toContain("npmRebuild: true")
      // npmRebuild was grouped under nativeModules, not left as a sibling key.
      expect(result.code.match(/npmRebuild/g)).toHaveLength(1)
    })
  }
})

describe("migrateProgrammaticSource — linux.syncDesktopName", () => {
  test("removes linux.syncDesktopName: true, preserving other linux props", () => {
    const result = run(`export default {\n  linux: {\n    target: "deb",\n    syncDesktopName: true,\n  },\n}\n`)
    expect(result.status).toBe("migrated")
    expect(result.code).not.toContain("syncDesktopName")
    expect(result.code).toContain(`target: "deb"`)
    expect(result.changes.some(c => c.key === "linux.syncDesktopName")).toBe(true)
    expect(result.warnings).toHaveLength(0)
  })

  test("removes linux.syncDesktopName: false and warns", () => {
    const result = run(`export default {\n  linux: {\n    syncDesktopName: false,\n  },\n}\n`)
    expect(result.status).toBe("migrated")
    expect(result.code).not.toContain("syncDesktopName")
    expect(result.warnings.some(w => w.includes("syncDesktopName") && w.includes("desktopName"))).toBe(true)
  })
})

describe("migrateProgrammaticSource — disableDefaultIgnoredFiles", () => {
  test("strips the root-level key, preserving surrounding properties", () => {
    const result = run(`export default {\n  appId: "com.a.b",\n  disableDefaultIgnoredFiles: true,\n  files: ["dist/**/*"],\n}\n`)
    expect(result.status).toBe("migrated")
    expect(result.code).not.toContain("disableDefaultIgnoredFiles")
    expect(result.code).toContain(`appId: "com.a.b"`)
    expect(result.code).toContain(`files: ["dist/**/*"]`)
    expect(result.changes.some(c => c.key === "disableDefaultIgnoredFiles")).toBe(true)
  })

  test("strips the key from platform config objects too (win/mas/masDev)", () => {
    const result = run(
      `export default {\n  win: {\n    target: "nsis",\n    disableDefaultIgnoredFiles: true,\n  },\n  mas: {\n    disableDefaultIgnoredFiles: true,\n  },\n  masDev: {\n    disableDefaultIgnoredFiles: true,\n  },\n}\n`
    )
    expect(result.status).toBe("migrated")
    expect(result.code).not.toContain("disableDefaultIgnoredFiles")
    expect(result.code).toContain(`target: "nsis"`)
  })
})

describe("migrateProgrammaticSource — includePdb", () => {
  test('includePdb: true joins the fileOptions the flat files move into as excludedExts: ["default", "!pdb"], preserving comments (TS satisfies)', () => {
    const src = `import type { Configuration } from "electron-builder"

// build config
export default {
  appId: "com.example.app",
  includePdb: true,
  files: [
    "dist/**", // compiled output
  ],
} satisfies Configuration
`
    const result = run(src)
    expect(result.status).toBe("migrated")
    expect(result.code).toBe(`import type { Configuration } from "electron-builder"

// build config
export default {
  fileOptions: {
    files: [
      "dist/**", // compiled output
    ],
    excludedExts: ["default", "!pdb"],
  },
  appId: "com.example.app",
} satisfies Configuration
`)
    expect(result.changes.map(c => c.description)).toEqual(['moved includePdb: true → fileOptions.excludedExts: ["default", "!pdb"]', "moved files → fileOptions.files"])
    expect(result.warnings).toHaveLength(0)
  })

  // v26 validated with ajv `coerceTypes: true`, which reads "true" / 1 as true and "false" / 0 / null as false
  test.each(['"true"', "1", "`true`", "1.0"])("includePdb: %s migrates like true", value => {
    const result = run(`export default {\n  includePdb: ${value},\n}\n`)
    expect(result.code).toBe(`export default {\n  fileOptions: {\n    excludedExts: ["default", "!pdb"],\n  },\n}\n`)
    expect(result.changes).toEqual([{ key: "includePdb", description: 'moved includePdb: true → fileOptions.excludedExts: ["default", "!pdb"]' }])
  })

  // In v26 it overrode an includePdb: true of another config layer, which a single file does not show, so the v27 default is written out.
  test.each(["false", '"false"', "0", "null"])('includePdb: %s becomes fileOptions.excludedExts: ["default"]', value => {
    const result = run(`export default {\n  appId: "com.a.b",\n  includePdb: ${value},\n}\n`)
    expect(result.code).toBe(`export default {\n  fileOptions: {\n    excludedExts: ["default"],\n  },\n  appId: "com.a.b",\n}\n`)
    expect(result.changes).toEqual([{ key: "includePdb", description: INCLUDE_PDB_CHANGES.overridesParent }])
    expect(result.warnings).toHaveLength(0)
  })

  // v26 read it as unset, so it never overrode another layer
  test("includePdb: undefined is removed without adding fileOptions", () => {
    const result = run(`export default {\n  appId: "com.a.b",\n  includePdb: undefined,\n}\n`)
    expect(result.code).toBe(`export default {\n  appId: "com.a.b",\n}\n`)
    expect(result.changes).toEqual([{ key: "includePdb", description: INCLUDE_PDB_CHANGES.removed }])
  })

  // v26 rejected any other value; keeping it makes the build guard report it
  test.each(['"yes"', "2", "[true]", "{}"])("includePdb: %s, which v26 rejected, is left in place with a warning", value => {
    const src = `export default {\n  extends: "./base.js",\n  includePdb: ${value},\n}\n`
    const result = run(src)
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('includePdb is not a boolean (v26 accepted true / false, "true" / "false", 1 / 0 and null), so it was left in place.')
  })

  test.each(['"./base.js"', '["./a.js", "./b.js"]', "parent", "null"])('includePdb: false in a config that extends %s becomes excludedExts: ["default"] as well', parent => {
    const result = run(`const parent = "./base.js"\nmodule.exports = {\n  extends: ${parent},\n  includePdb: false,\n  files: ["dist/**"],\n}\n`, "electron-builder.cjs")
    expect(result.code).toBe(
      `const parent = "./base.js"\nmodule.exports = {\n  fileOptions: {\n    files: ["dist/**"],\n    excludedExts: ["default"],\n  },\n  extends: ${parent},\n}\n`
    )
    expect(result.changes.map(c => c.description)).toEqual([INCLUDE_PDB_CHANGES.overridesParent, "moved files → fileOptions.files"])
    // migrate-schema cannot name the file a variable gives
    expect(result.warnings.map(w => w.split(",")[0])).toEqual(parent === "parent" ? ["extends is not a string literal"] : [])
  })

  test.each<[string, string, string, string]>([
    [
      "an existing root list, which already replaces the parent's",
      `extends: "./b.js", includePdb: false, fileOptions: { excludedExts: ["default", "map"] }`,
      `extends: "./b.js", fileOptions: { excludedExts: ["default", "map"] }`,
      INCLUDE_PDB_CHANGES.removed,
    ],
    // the list ships .pdb files, which the description says instead of "excluded by default"
    ["a root list without .pdb files", `includePdb: false, fileOptions: { excludedExts: ["map"] }`, `fileOptions: { excludedExts: ["map"] }`, INCLUDE_PDB_CHANGES.listKeepsPdb],
    ["an empty root list", `includePdb: false, fileOptions: { excludedExts: [] }`, `fileOptions: { excludedExts: [] }`, INCLUDE_PDB_CHANGES.listKeepsPdb],
    // a string literal is a one-entry list
    ["a string-literal root list", `includePdb: false, fileOptions: { excludedExts: 'default' }`, `fileOptions: { excludedExts: 'default' }`, INCLUDE_PDB_CHANGES.removed],
    [
      "a string-literal root list without .pdb files",
      `includePdb: "false", fileOptions: { excludedExts: "map" }`,
      `fileOptions: { excludedExts: "map" }`,
      INCLUDE_PDB_CHANGES.listKeepsPdb,
    ],
    [
      "a null root list, which is replaced",
      `includePdb: 0, fileOptions: { excludedExts: null }`,
      `fileOptions: { excludedExts: ["default"] }`,
      INCLUDE_PDB_CHANGES.overridesParent,
    ],
  ])("includePdb: false next to %s", (_name, body, expected, description) => {
    const result = run(`module.exports = { ${body} }\n`, "electron-builder.cjs")
    expect(result.code).toBe(`module.exports = { ${expected} }\n`)
    expect(result.changes).toEqual([{ key: "includePdb", description }])
    expect(result.warnings).toHaveLength(0)
  })

  test.each<[string, string]>([
    ["fileOptions: shared", `fileOptions is not an object literal; ${includePdbManualStep(false)}`],
    [
      "fileOptions: { excludedExts: shared }",
      `fileOptions.excludedExts is not a string or array literal (or a spread may set it); remove includePdb: false manually, and set excludedExts: ["default"] where it is unset (written out, it keeps overriding an includePdb: true from another config layer). ${INCLUDE_PDB_LINK}`,
    ],
  ])("includePdb: false is left in place when the root list cannot be read (%s)", (fileOptions, warning) => {
    const src = `const shared = {}\nmodule.exports = { includePdb: false, ${fileOptions} }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([warning])
  })

  // v26 merged the config passed to build() over the config file, so its false overrode an includePdb: true there
  test.each<[string, string, string]>([
    ["inline", `await build({ config: {\n  includePdb: false,\n} })\n`, `await build({ config: {\n  fileOptions: {\n    excludedExts: ["default"],\n  },\n} })\n`],
    [
      "through a const",
      `const options = {\n  appId: "com.a.b",\n  includePdb: false,\n}\nawait build({ config: options })\n`,
      `const options = {\n  fileOptions: {\n    excludedExts: ["default"],\n  },\n  appId: "com.a.b",\n}\nawait build({ config: options })\n`,
    ],
  ])(
    'includePdb: false in the config of a build() call (%s) becomes fileOptions: { excludedExts: ["default"] }, which still overrides the config file\'s',
    (_name, call, expected) => {
      const prelude = `import { build } from "electron-builder"\n`
      const result = run(prelude + call, "build.mjs")
      expect(result.status).toBe("migrated")
      expect(result.code).toBe(prelude + expected)
      expect(result.changes).toEqual([{ key: "includePdb", description: INCLUDE_PDB_CHANGES.overridesParent }])
      expect(result.warnings).toHaveLength(0)
      expect(run(result.code, "build.mjs").status).toBe("no-op")
    }
  )

  test("excludedExts goes into an existing fileOptions object literal", () => {
    const result = run(`module.exports = {\n  includePdb: true,\n  fileOptions: {\n    files: ["dist/**"],\n  },\n}\n`, "electron-builder.cjs")
    expect(result.code).toBe(`module.exports = {\n  fileOptions: {\n    excludedExts: ["default", "!pdb"],\n    files: ["dist/**"],\n  },\n}\n`)
  })

  test('"!pdb" is appended to existing root and platform lists that exclude .pdb files, keeping their layout and comments', () => {
    const src = `export default {
  includePdb: true,
  fileOptions: {
    excludedExts: [
      "default",
      "map", // source maps
    ],
  },
  win: {
    fileOptions: { excludedExts: ["default"] },
  },
  linux: {
    fileOptions: {
      excludedExts: [
        "default"
      ],
    },
  },
  mac: {
    fileOptions: { excludedExts: ["map"] },
  },
}
`
    const result = run(src)
    expect(result.code).toBe(`export default {
  fileOptions: {
    excludedExts: [
      "default",
      "map", // source maps
      "!pdb",
    ],
  },
  win: {
    fileOptions: { excludedExts: ["default", "!pdb"] },
  },
  linux: {
    fileOptions: {
      excludedExts: [
        "default",
        "!pdb"
      ],
    },
  },
  mac: {
    fileOptions: { excludedExts: ["map"] },
  },
}
`)
    expect(result.changes.map(c => c.key)).toEqual(["includePdb", "win.fileOptions.excludedExts", "linux.fileOptions.excludedExts"])
    expect(result.changes[0].description).toBe('moved includePdb: true → "!pdb" in fileOptions.excludedExts')
  })

  test.each<[string, string, string, string[]]>([
    [
      "root and platform lists that exclude .pdb files become array literals, keeping their quotes",
      "fileOptions: { excludedExts: 'default' },\n  win: { fileOptions: { excludedExts: `pdb` } },\n  linux: { fileOptions: { excludedExts: \"map\" } },",
      'fileOptions: { excludedExts: [\'default\', "!pdb"] },\n  win: { fileOptions: { excludedExts: [`pdb`, "!pdb"] } },\n  linux: { fileOptions: { excludedExts: "map" } },',
      [INCLUDE_PDB_CHANGES.appended, 'added "!pdb" to win.fileOptions.excludedExts (includePdb: true; a platform-level excludedExts replaces the root one)'],
    ],
    ["a root list that keeps .pdb files is left alone", 'fileOptions: { excludedExts: "map" },', 'fileOptions: { excludedExts: "map" },', [INCLUDE_PDB_CHANGES.unneeded]],
  ])("includePdb: true next to a string-literal list (a one-entry list): %s", (_name, body, expected, descriptions) => {
    const result = run(`export default {\n  includePdb: true,\n  ${body}\n}\n`)
    expect(result.code).toBe(`export default {\n  ${expected}\n}\n`)
    expect(result.changes.map(c => c.description)).toEqual(descriptions)
    expect(result.warnings).toHaveLength(0)
    expect(run(result.code).status).toBe("no-op")
  })

  // "!pdb" appended to `[...base]` with an empty `base` would leave only removals, which the build rejects
  test("includePdb: true next to a root list with an element the AST cannot read is left in place with a warning", () => {
    const src = `const base = []\nmodule.exports = { includePdb: true, fileOptions: { excludedExts: [...base] } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([
      `fileOptions.excludedExts has elements that cannot be read (a spread, an identifier, …); if it excludes .pdb files, add "!pdb" to it, and remove includePdb: true manually. ${INCLUDE_PDB_LINK}`,
    ])
  })

  test('a platform list with an element the AST cannot read gets a warning instead of "!pdb"', () => {
    const result = run(`const base = []\nmodule.exports = { includePdb: true, win: { fileOptions: { excludedExts: [...base] } } }\n`, "electron-builder.cjs")
    expect(result.code).toContain("excludedExts: [...base]")
    expect(result.code).not.toContain('[...base, "!pdb"]')
    expect(result.code).toContain('excludedExts: ["default", "!pdb"]')
    expect(result.warnings).toEqual([expect.stringContaining('win.fileOptions.excludedExts cannot be read; if it excludes .pdb files, add "!pdb" to it manually')])
  })

  test('includePdb: true kept next to a root list the AST cannot read still adds "!pdb" to a readable platform list', () => {
    for (const rootList of ["[...base]", "shared"]) {
      const result = run(
        `const base = ["default"]\nconst shared = base\nmodule.exports = { includePdb: true, fileOptions: { excludedExts: ${rootList} }, win: { fileOptions: { excludedExts: ["default"] } } }\n`,
        "electron-builder.cjs"
      )
      expect(result.code).toContain("includePdb: true")
      expect(result.code).toContain(`excludedExts: ${rootList} }`)
      expect(result.code).toContain('win: { fileOptions: { excludedExts: ["default", "!pdb"] } }')
      expect(result.warnings).toHaveLength(1)
      expect(run(result.code, "electron-builder.cjs").changes).toHaveLength(0)
    }
  })

  // as migrateConfig, which reads only the string entries (the schema rejects the others)
  test("a non-string literal element does not make a list unreadable", () => {
    const result = run(
      `module.exports = { includePdb: true, fileOptions: { excludedExts: ["default", 5] }, win: { fileOptions: { excludedExts: ["default", true] } } }\n`,
      "electron-builder.cjs"
    )
    expect(result.code).toContain('excludedExts: ["default", 5, "!pdb"]')
    expect(result.code).toContain('excludedExts: ["default", true, "!pdb"]')
    expect(result.code).not.toContain("includePdb")
    expect(result.warnings).toHaveLength(0)
  })

  test("includePdb: false next to a root list with an element the AST cannot read is removed, since the list replaces a parent's", () => {
    const result = run(`const base = ["map"]\nmodule.exports = { includePdb: false, fileOptions: { excludedExts: [...base] } }\n`, "electron-builder.cjs")
    expect(result.code).not.toContain("includePdb")
    expect(result.code).toContain("excludedExts: [...base]")
    expect(result.changes.map(c => c.description)).toEqual([INCLUDE_PDB_CHANGES.removed])
    expect(result.warnings).toHaveLength(0)
  })

  test.each<[string, string]>([
    ["an expression", `export default {\n  includePdb: process.env.PDB === "1",\n}\n`],
    ["a shorthand", `const includePdb = true\nexport default {\n  includePdb,\n}\n`],
  ])("a value that is not a literal (%s) is left in place with a warning", (_name, src) => {
    const result = run(src)
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([
      'includePdb is not a literal true or false, so it was left in place. The build excludes .pdb files by default: remove includePdb, and where it is true set fileOptions.excludedExts: ["default", "!pdb"] ' +
        `(e.g. excludedExts: <condition> ? ["default", "!pdb"] : ["default"]). ${INCLUDE_PDB_LINK}`,
    ])
  })

  test.each<[string, string]>([
    ["fileOptions: shared", `fileOptions is not an object literal; replace includePdb: true with fileOptions.excludedExts: ["default", "!pdb"] manually. ${INCLUDE_PDB_LINK}`],
    [
      "fileOptions: { excludedExts: shared }",
      `fileOptions.excludedExts is not a string or array literal (or a spread may set it); add "!pdb" to it and remove includePdb: true manually. ${INCLUDE_PDB_LINK}`,
    ],
    [
      "fileOptions: { ...shared }",
      `fileOptions.excludedExts is not a string or array literal (or a spread may set it); add "!pdb" to it and remove includePdb: true manually. ${INCLUDE_PDB_LINK}`,
    ],
  ])("includePdb: true is left in place when the root list cannot be read (%s)", (fileOptions, warning) => {
    const src = `const shared = {}\nmodule.exports = { includePdb: true, ${fileOptions} }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([warning])
  })

  test("a platform fileOptions the AST cannot read is reported", () => {
    const result = run(`const shared = {}\nmodule.exports = {\n  includePdb: true,\n  win: { fileOptions: shared },\n}\n`, "electron-builder.cjs")
    expect(result.code).toBe(`const shared = {}\nmodule.exports = {\n  fileOptions: {\n    excludedExts: ["default", "!pdb"],\n  },\n  win: { fileOptions: shared },\n}\n`)
    expect(result.warnings).toEqual([`win.fileOptions.excludedExts cannot be read; if it excludes .pdb files, add "!pdb" to it manually (includePdb: true). ${INCLUDE_PDB_LINK}`])
  })

  test.each<[string, string]>([
    ["a shorthand", "win"],
    ["an identifier", "win: shared"],
    ["a call", "win: makeWin()"],
  ])("a platform section that is not an object literal (%s) is reported, and for includePdb: true its excludedExts too", (_name, win) => {
    const prelude = `const shared = {}\nconst win = shared\nconst makeWin = () => shared\n`
    const result = run(`${prelude}module.exports = {\n  includePdb: true,\n  ${win},\n}\n`, "electron-builder.cjs")
    expect(result.code).toBe(`${prelude}module.exports = {\n  fileOptions: {\n    excludedExts: ["default", "!pdb"],\n  },\n  ${win},\n}\n`)
    expect(result.warnings).toEqual([
      UNREADABLE_WIN,
      `win cannot be read; if its fileOptions.excludedExts excludes .pdb files, add "!pdb" to it manually (includePdb: true). ${INCLUDE_PDB_LINK}`,
    ])
    expect(run(`${prelude}module.exports = {\n  includePdb: false,\n  ${win},\n}\n`, "electron-builder.cjs").warnings).toEqual([UNREADABLE_WIN])
  })

  test("a second run is a no-op", () => {
    const first = run(`export default {\n  includePdb: true,\n  files: ["dist/**"],\n  win: { fileOptions: { excludedExts: ["default"] } },\n}\n`)
    expect(first.status).toBe("migrated")
    const second = run(first.code)
    expect(second.status).toBe("no-op")
    expect(second.changes).toHaveLength(0)
    expect(second.warnings).toHaveLength(0)
  })
})

// v26 excluded .pdb files whatever `files` said unless includePdb was true; in v27 a pattern that names them includes the ones it matches.
describe("migrateProgrammaticSource — files patterns that name .pdb files", () => {
  const advisory = (...patterns: Array<[string, string]>) => [pdbFilesPatternsAdvisory(patterns.map(([key, pattern]) => ({ key, pattern })))]

  test.each<[string, string[]]>([
    [`{ includePdb: false, files: ["**/*", "native/*.pdb"] }`, advisory(["fileOptions.files", "native/*.pdb"])],
    [`{ fileOptions: { files: ["dist/**/*", 'native/*.{node,pdb}'] }, extraFiles: ["e"] }`, advisory(["fileOptions.files", "native/*.{node,pdb}"])],
    [`{ files: \`**/*.pdb\`, fileOptions: null }`, advisory(["fileOptions.files", "**/*.pdb"])],
    [
      `{ win: { files: [{ filter: ["**/*.pdb", "!x.pdb"] }, { from: "native", filter: "*.pdb" }] }, linux: { fileOptions: { files: { from: ".", to: "x", filter: "addon.pdb" } } } }`,
      advisory(["win.fileOptions.files", "**/*.pdb"], ["linux.fileOptions.files", "addon.pdb"]),
    ],
  ])("%s is advised", (body, expected) => {
    expectAdvisories(body, expected)
  })

  test("what the AST cannot read is skipped", () => {
    const prelude = `const pattern = "a.pdb"\nconst filter = "b.pdb"\nconst dir = "."\nconst shared = { files: ["c.pdb"] }\n`
    expectAdvisories(
      `{ files: [pattern, "native/*.pdb", { filter }, { from: dir, filter: "*.pdb" }, ...[], { filter: [filter] }] }`,
      advisory(["fileOptions.files", "native/*.pdb"]),
      prelude
    )
    expectAdvisories(
      `{ files: pattern, win: shared, linux: { fileOptions: shared, files: ["l.pdb"] }, mac: { fileOptions: { files: ["m.pdb"], ...shared }, entitlements: "e.plist", entitlementsInherit: "ei.plist" } }`,
      [],
      prelude
    )
  })

  test.each([
    `{ files: ["**/*", "!**/*.pdb", "!native/*.{node,pdb}"] }`,
    `{ files: ["**/*", "**/*.pdbx", "**/*.d.ts", "native/**"] }`,
    `{ files: [{ from: "native", filter: ["*.pdb"] }], fileOptions: { extraResources: ["*.pdb"] } }`,
    // the flat key is dropped, since fileOptions.files is also set
    `{ files: ["native/*.pdb"], fileOptions: { files: ["**/*"] } }`,
  ])("%s is not advised", body => {
    expectAdvisories(body, [])
  })

  test("an advisory alone leaves a migrated config untouched", () => {
    const src = `export default {\n  fileOptions: { files: ["**/*", "native/*.pdb"], excludedExts: ["default"] },\n}\n`
    const result = run(src)
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.advisories).toEqual(advisory(["fileOptions.files", "native/*.pdb"]))
  })
})

describe("migrateProgrammaticSource — unsupported shapes (bail with reason)", () => {
  test("spread is unsupported", () => {
    const result = run(`const base = {}\nexport default {\n  ...base,\n  npmRebuild: true,\n}\n`)
    expect(result.status).toBe("unsupported")
    expect(result.unsupportedReason).toMatch(/spread/)
    expect(result.code).toContain("...base") // source unchanged
  })

  test("dynamically built function config is unsupported", () => {
    const result = run(`export default () => {\n  const c = {}\n  if (process.env.CI) return { npmRebuild: false }\n  return { npmRebuild: true }\n}\n`)
    expect(result.status).toBe("unsupported")
  })

  test("no config object found", () => {
    const result = run(`console.log("hello")\n`)
    expect(result.status).toBe("unsupported")
  })

  test("computed key is unsupported", () => {
    const result = run(`const k = "npmRebuild"\nexport default {\n  [k]: true,\n}\n`)
    expect(result.status).toBe("unsupported")
    expect(result.unsupportedReason).toMatch(/spread|computed/)
  })
})

describe("migrateProgrammaticSource — formatting & comment fidelity", () => {
  test("moves mac signing fields into mac.sign, preserving everything else", () => {
    const src = `export default {
  mac: {
    target: "dmg",
    hardenedRuntime: true,
    gatekeeperAssess: true,
    extendInfo: {
      NSCameraUsageDescription: "cam",
    },
  },
}
`
    const result = run(src)
    expect(result.status).toBe("migrated")
    // Compare parsed objects, not whitespace: the signing fields are grouped under mac.sign,
    // everything else is preserved, and the top-level shape is unchanged.
    // gatekeeperAssess is removed, not moved: @electron/osx-sign 2.x dropped the spctl --assess
    // step, so mac.sign.gatekeeperAssess does not exist and the schema rejects it.
    expect(objFromCjs(result.code)).toEqual({
      mac: {
        sign: {
          hardenedRuntime: true,
        },
        target: "dmg",
        extendInfo: {
          NSCameraUsageDescription: "cam",
        },
      },
    })
    expect(result.changes.some(c => c.key === "mac.gatekeeperAssess")).toBe(true)
  })

  test("preserves comments, imports, and functions on untouched code", () => {
    const src = `import { notarize } from "./notarize"

// Build configuration
export default {
  // sign on macOS
  afterSign: async ctx => {
    await notarize(ctx)
  },
  npmRebuild: true,
}
`
    const result = run(src)
    expect(result.status).toBe("migrated")
    expect(result.code).toContain(`import { notarize } from "./notarize"`)
    expect(result.code).toContain("// Build configuration")
    expect(result.code).toContain("afterSign: async ctx => {")
    expect(result.code).toContain("await notarize(ctx)")
    expect(result.code).toContain("nativeModules: {")
  })

  test("no-op when already migrated", () => {
    const src = `export default {\n  appId: "com.example.app",\n  nativeModules: {\n    npmRebuild: true,\n  },\n}\n`
    const result = run(src)
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
  })
})

describe("migrateProgrammaticSource — boolean inversions", () => {
  test("squirrelWindows.noMsi literal → msi inverted", () => {
    const result = run(`export default {\n  squirrelWindows: {\n    noMsi: true,\n  },\n}\n`)
    expect(result.code).toContain("msi: false")
    expect(result.code).not.toContain("noMsi")
  })

  test("npmSkipBuildFromSource with non-literal value wraps with !()", () => {
    const result = run(`export default {\n  npmSkipBuildFromSource: process.env.FROM_SOURCE !== "1",\n}\n`)
    expect(result.code).toContain(`buildDependenciesFromSource: !(process.env.FROM_SOURCE !== "1")`)
    expect(result.code).toContain("nativeModules")
  })
})

describe("migrateProgrammaticSource — per-rule coverage (CJS, drift-checked vs migrateConfig)", () => {
  const fixtures: Record<string, string> = {
    electronCompile: `module.exports = { electronCompile: true, appId: "a" }\n`,
    framework: `module.exports = { framework: "electron", nodeVersion: "current", launchUiVersion: "1.0.0" }\n`,
    nativeModules: `module.exports = { buildDependenciesFromSource: true, nodeGypRebuild: false, npmRebuild: true, nativeRebuilder: "sequential" }\n`,
    npmSkip: `module.exports = { npmSkipBuildFromSource: true }\n`,
    asarUnpack: `module.exports = { asarUnpack: ["**/*.node"] }\n`,
    asarTrue: `module.exports = { asar: true, disableAsarIntegrity: true }\n`,
    asarObject: `module.exports = { asar: { unpackDir: "foo" }, disableSanityCheckAsar: true }\n`,
    appImage: `module.exports = { appImage: { systemIntegration: "ask" } }\n`,
    appImageMixed: `module.exports = { appImage: { systemIntegration: "ask", artifactName: "x.AppImage" } }\n`,
    helperBundleId: `module.exports = { "helper-bundle-id": "com.example.helper" }\n`,
    squirrel: `module.exports = { squirrelWindows: { noMsi: true } }\n`,
    macSign: `module.exports = { mac: { identity: "Dev", hardenedRuntime: true, signIgnore: "foo" } }\n`,
    macUniversal: `module.exports = { mac: { mergeASARs: true, x64ArchFiles: "*" } }\n`,
    macSignNull: `module.exports = { mac: { sign: null, identity: "Dev" } }\n`,
    winSigntool: `module.exports = { win: { signtoolOptions: { certificateFile: "c.pfx", publisherName: "Me" } } }\n`,
    winAzure: `module.exports = { win: { azureSignOptions: { endpoint: "https://x", customField: "v" } } }\n`,
    snapBase: `module.exports = { snap: { base: "core22", confinement: "strict" } }\n`,
    snapNoBase: `module.exports = { snap: { confinement: "strict" } }\n`,
    publishGithub: `module.exports = { publish: [{ provider: "github", vPrefixedTagName: false }] }\n`,
    publishGithubGitlab: `module.exports = { publish: [{ provider: "github", vPrefixedTagName: false }, { provider: "gitlab", vPrefixedTagName: false }] }\n`,
    electronDownload: `module.exports = { electronDownload: { mirror: "https://m", isVerifyChecksum: false, cache: "/tmp" } }\n`,
    electronDownloadForce: `module.exports = { electronDownload: { force: true, mirrorOptions: { mirror: "https://m" } } }\n`,
    electronGetLegacy: `module.exports = { electronGet: { mirror: "https://m", isVerifyChecksum: false } }\n`,
    platformAsarUnpack: `module.exports = { mac: { asarUnpack: ["**/*.node"] }, win: { asar: true, asarUnpack: "x.dll" }, masDev: { asar: { smartUnpack: false }, asarUnpack: "y" } }\n`,
    platformAsarDisabled: `module.exports = { linux: { asar: false, asarUnpack: "x" }, win: { asarUnpack: "y" }, asar: false }\n`,
    rootAsarFalse: `module.exports = { asar: false, asarUnpack: "x", disableSanityCheckAsar: true }\n`,
    toolsets: `module.exports = { toolsets: { wine: null, nsis: "1.2.1", appimage: "1.0.2" } }\n`,
    toolsetsWithdrawnAppImage: `module.exports = { toolsets: { appimage: "1.2.0", nsis: "2.0.4" } }\n`,
    toolsetsLinuxToolsMac: `module.exports = { toolsets: { appimage: "1.2.0", linuxToolsMac: { url: "file:///opt/linux-tools-mac" }, wine: null, archive: "system" } }\n`,
    toolsetsLinuxToolsMacNull: `module.exports = { toolsets: { linuxToolsMac: null } }\n`,
    nativeRebuilderLegacy: `module.exports = { nativeRebuilder: "legacy", npmRebuild: false }\n`,
    macNulls: `module.exports = { mac: { sign: null, type: null, provisioningProfile: null, identity: null, singleArchFiles: null } }\n`,
    macOnlyNulls: `module.exports = { mac: { sign: null, type: null, target: "dmg" } }\n`,
    publishTagPrefixKept: `module.exports = { publish: { provider: "github", tagNamePrefix: "release-", vPrefixedTagName: false } }\n`,
    publishTagPrefixEmpty: `module.exports = { publish: [{ provider: "github", tagNamePrefix: "" }, { provider: "github", tagNamePrefix: "", vPrefixedTagName: false }] }\n`,
    publishInTargetSection: `module.exports = { nsis: { publish: { provider: "github", vPrefixedTagName: false } }, dmg: { publish: [{ provider: "github", vPrefixedTagName: true }] } }\n`,
    snapCore24: `module.exports = { snap: { base: "core24", allowNativeWayland: true, grade: "stable" } }\n`,
    winSignAndEditFalse: `module.exports = { win: { signAndEditExecutable: false } }\n`,
    winSignDisabledLegacy: `module.exports = { win: { signExecutable: false, signtoolOptions: { certificateFile: "c.pfx" } } }\n`,
    winSignNullSigntool: `module.exports = { win: { sign: null, signtoolOptions: { certificateFile: "c.pfx" } } }\n`,
    fileOptions: `module.exports = { files: ["dist/**"], extraResources: "r", mac: { extraFiles: ["f"] }, linux: { files: ["!x"], fileOptions: null } }\n`,
    fileOptionsExisting: `module.exports = { extraFiles: ["e"], fileOptions: { files: ["dist/**"] }, win: { files: ["flat"], fileOptions: { files: ["nested"] } } }\n`,
    fileOptionsWithMacSign: `module.exports = { mac: { identity: "Dev", files: ["!x"], extraResources: [{ from: "a", to: "b" }] }, masDev: { extraFiles: "f" } }\n`,
    includePdbTrue: `module.exports = { appId: "a", includePdb: true }\n`,
    includePdbFalse: `module.exports = { includePdb: false, win: { fileOptions: { excludedExts: ["default"] } } }\n`,
    includePdbWithFiles: `module.exports = { includePdb: true, files: ["dist/**"], fileOptions: null, mac: { files: ["m"] } }\n`,
    includePdbExistingLists: `module.exports = { includePdb: true, extraFiles: ["e"], fileOptions: { files: ["d"], excludedExts: ["default", "map"] }, win: { files: ["w"], fileOptions: { excludedExts: ["default"] } }, linux: { fileOptions: { excludedExts: ["map"] } }, mas: { fileOptions: { excludedExts: null } } }\n`,
    includePdbListsKeepPdb: `module.exports = { includePdb: true, fileOptions: { excludedExts: ["default", "!pdb"] }, masDev: { fileOptions: { excludedExts: [] } } }\n`,
    includePdbCoercedTrue: `module.exports = { includePdb: "true", win: { fileOptions: { excludedExts: ["default"] } } }\n`,
    includePdbCoercedOne: `module.exports = { includePdb: 1, files: ["dist/**"], fileOptions: { excludedExts: ["default", "map"] } }\n`,
    includePdbCoercedFalse: `module.exports = { appId: "a", includePdb: "false", win: { fileOptions: { excludedExts: ["default"] } } }\n`,
    includePdbCoercedZero: `module.exports = { includePdb: 0, extends: null }\n`,
    includePdbFalseExtends: `module.exports = { extends: "./base.js", includePdb: false, files: ["dist/**"], win: { fileOptions: { excludedExts: ["default"] } } }\n`,
    includePdbNullExtendsNullList: `module.exports = { extends: ["./a.js"], includePdb: null, fileOptions: { files: ["d"], excludedExts: null } }\n`,
    includePdbFalseExtendsExistingList: `module.exports = { extends: "./base.js", includePdb: "false", fileOptions: { excludedExts: ["map"] } }\n`,
    // an entry of an extends list, which has no extends of its own
    includePdbFalseAlone: `module.exports = { includePdb: false }\n`,
    includePdbFalseFileOptionsNull: `module.exports = { includePdb: false, files: ["dist/**"], fileOptions: null, linux: { files: ["l"] } }\n`,
    includePdbNullExistingFileOptions: `module.exports = { includePdb: null, extraResources: ["r"], fileOptions: { files: ["d"] } }\n`,
    includePdbZeroEmptyList: `module.exports = { includePdb: 0, fileOptions: { excludedExts: [] }, win: { fileOptions: { excludedExts: ["default"] } } }\n`,
    // a single string is a one-entry list
    includePdbStringLists: `module.exports = { includePdb: true, fileOptions: { excludedExts: "default" }, win: { fileOptions: { excludedExts: "pdb" } }, linux: { fileOptions: { excludedExts: "map" } } }\n`,
    includePdbStringListKeepsPdb: `module.exports = { includePdb: 1, fileOptions: { excludedExts: "map" }, masDev: { fileOptions: { excludedExts: "default" } } }\n`,
    includePdbFalseStringList: `module.exports = { includePdb: false, fileOptions: { excludedExts: "map" }, win: { fileOptions: { excludedExts: "default" } } }\n`,
    includePdbFalseListKeepsPdb: `module.exports = { includePdb: "false", fileOptions: { excludedExts: ["default", "!pdb"] } }\n`,
    // with the advisory for files patterns that name .pdb files (its parity is checked in "advisories match migrateConfig")
    pdbFilesPatterns: `module.exports = { extends: "./base.js", includePdb: false, files: ["**/*", "native/*.{node,pdb}"], win: { files: [{ filter: ["**/*.pdb"] }, { from: "native", filter: "*.pdb" }] }, linux: { fileOptions: { files: [{ from: ".", filter: "addon.pdb" }] } } }\n`,
    pdbFilesPatternsTrue: `module.exports = { includePdb: true, files: "native/*.pdb", mas: { files: ["**/*", "!**/*.pdb"] } }\n`,
    pdbFilesPatternsDropped: `module.exports = { files: ["native/*.pdb"], fileOptions: { files: ["**/*"] }, masDev: { extraFiles: ["x.pdb"], fileOptions: { files: { filter: "y.pdb" } } } }\n`,
    // a moved key that the target object already has takes the moved value (merged for asar.unpack), as in migrateConfig
    asarNull: `module.exports = { asar: null, asarUnpack: ["**/*.node"] }\n`,
    asarUnpackMerged: `module.exports = { asar: { unpack: ["a"] }, asarUnpack: ["b"] }\n`,
    asarUnpackOrder: `module.exports = { "asar-unpack": "a", asarUnpack: ["b"], "asar-unpack-dir": "c", asar: { unpackDir: "d" } }\n`,
    asarDisableIntegrityExisting: `module.exports = { asar: { disableIntegrity: false }, disableAsarIntegrity: true }\n`,
    macIdentityNextToSignIdentity: `module.exports = { mac: { identity: "B", sign: { identity: "A" } } }\n`,
    nativeModulesExistingKey: `module.exports = { nativeModules: { npmRebuild: false }, npmRebuild: true }\n`,
    npmSkipNextToNativeModulesKey: `module.exports = { nativeModules: { buildDependenciesFromSource: true }, npmSkipBuildFromSource: true }\n`,
    macUniversalExistingKey: `module.exports = { mac: { universal: { mergeASARs: false }, mergeASARs: true } }\n`,
    // v26 built from snapcraft and ignored snap when both were set; a null snapcraft did not count
    snapNextToSnapcraft: `module.exports = { snap: { confinement: "classic" }, snapcraft: { base: "core22", core22: { grade: "stable" } } }\n`,
    snapNextToSnapcraftNull: `module.exports = { snap: { base: "core22", grade: "devel" }, snapcraft: null }\n`,
    snapArtifactNameAndPublish: `module.exports = { snap: { base: "core22", artifactName: "x.snap", publish: { provider: "snapStore", channels: ["edge"] }, grade: "stable" } }\n`,
    // the GitHub tag options of a snap.publish are replaced as it moves to snapcraft.publish, whatever the base
    snapPublishTagOptions: `module.exports = { snap: { publish: [{ provider: "github", vPrefixedTagName: true }, { provider: "github", tagNamePrefix: "", vPrefixedTagName: false }, "snapStore"] } }\n`,
    snapCustomPublishTagOptions: `module.exports = { snap: { base: "custom", publish: { provider: "github", vPrefixedTagName: false }, grade: "devel" } }\n`,
    snapBaseNull: `module.exports = { snap: { base: null, confinement: "strict" } }\n`,
    snapString: `module.exports = { appId: "a", snap: "x" }\n`,
    winSigningNulls: `module.exports = { win: { signtoolOptions: null, azureSignOptions: null } }\n`,
    winSignDisabledAzureNull: `module.exports = { win: { signExecutable: false, azureSignOptions: null } }\n`,
    winAzureNullSigntool: `module.exports = { win: { azureSignOptions: null, signtoolOptions: { certificateFile: "c.pfx", publisherName: "CN=A" } } }\n`,
    winAzureExtras: `module.exports = { win: { azureSignOptions: { endpoint: "https://e/", certificateProfileName: "p", codeSigningAccountName: "a", publisherName: "CN=A", A: null, B: true, C: 1, D: \`t\`, E: false, F: 0 } } }\n`,
    winAzureExtraNextToMetadata: `module.exports = { win: { azureSignOptions: { endpoint: "https://e/", X: "x", additionalMetadata: { X: "old", Y: "y" } } } }\n`,
    publishInSnapcraftBase: `module.exports = { snapcraft: { base: "core22", core22: { publish: { provider: "github", vPrefixedTagName: false } } } }\n`,
  }

  for (const [name, src] of Object.entries(fixtures)) {
    test(`${name}: migrated output deep-equals migrateConfig`, () => {
      const result = run(src, "electron-builder.cjs")
      expect(result.status).toBe("migrated")
      const fromCodemod = objFromCjs(result.code)
      const fromObject = migrateConfig(objFromCjs(src)).migrated
      expect(fromCodemod).toEqual(fromObject)
    })
  }
})

describe("migrateProgrammaticSource — toolsets", () => {
  test('rewrites the withdrawn appimage "1.2.0" pin to "1.2.1" with the same change note as migrateConfig', () => {
    const src = `export default {\n  toolsets: {\n    // pinned for the static runtime\n    appimage: "1.2.0",\n  },\n}\n`
    const result = run(src)
    expect(result.status).toBe("migrated")
    expect(result.code).toBe(`export default {\n  toolsets: {\n    // pinned for the static runtime\n    appimage: "1.2.1",\n  },\n}\n`)
    expect(result.changes).toEqual(migrateConfig({ toolsets: { appimage: "1.2.0" } }).changes)
  })

  test("leaves a current appimage pin and an unknown one untouched", () => {
    for (const pin of ["1.2.1", "latest", "constructor"]) {
      const src = `export default {\n  toolsets: {\n    appimage: "${pin}",\n  },\n}\n`
      const result = run(src)
      expect(result.status).toBe("no-op")
      expect(result.code).toBe(src)
    }
  })

  test.each<[string, string, unknown]>([
    ["a version pin", `"1.1.1"`, "1.1.1"],
    ['"latest"', `"latest"`, "latest"],
    ["null", "null", null],
    ["a custom bundle", `{ url: "file:///opt/linux-tools-mac" }`, { url: "file:///opt/linux-tools-mac" }],
  ])("removes toolsets.linuxToolsMac set to %s with the change note and advisory of migrateConfig", (_name, valueText, value) => {
    const src = `export default {\n  toolsets: {\n    appimage: "1.2.1",\n    linuxToolsMac: ${valueText},\n  },\n}\n`
    const result = run(src)
    expect(result.status).toBe("migrated")
    expect(result.code).toBe(`export default {\n  toolsets: {\n    appimage: "1.2.1",\n  },\n}\n`)
    const expected = migrateConfig({ toolsets: { appimage: "1.2.1", linuxToolsMac: value } })
    expect(result.changes).toEqual(expected.changes)
    expect(result.advisories).toEqual(expected.advisories)
    expect(result.advisories).toEqual([LINUX_TOOLS_MAC_ADVISORY])
  })

  // the "latest" of wine is the host Wine, and only some toolsets have a "0.0.0" legacy bundle
  test("removes a toolset set to null with the change note of migrateConfig", () => {
    const config = { toolsets: { wine: null, nsis: null, archive: null, executables: null } }
    const result = run(`module.exports = ${JSON.stringify(config)}\n`, "electron-builder.cjs")
    expect(objFromCjs(result.code)).toEqual({ toolsets: { executables: null } })
    expect(result.changes).toEqual(migrateConfig(config).changes)
    expect(result.changes.map(it => it.description)).toEqual([
      'removed toolsets.wine: null (null is rejected; unset resolves to "latest": the host Wine ("system"), which a macOS build of a Windows target needs installed — pin "0.0.0" to keep the legacy bundle)',
      'removed toolsets.nsis: null (null is rejected; unset resolves to "latest": the newest bundle — pin "0.0.0" to keep the legacy bundle)',
      'removed toolsets.archive: null (null is rejected; unset resolves to "latest": the newest bundle)',
    ])
  })

  test("removes toolsets.linuxToolsMac whose value is not a literal", () => {
    const result = run(`export default {\n  toolsets: {\n    linuxToolsMac: process.env.LINUX_TOOLS_MAC,\n  },\n}\n`)
    expect(result.status).toBe("migrated")
    expect(result.code).not.toContain("linuxToolsMac")
    expect(result.advisories).toEqual([LINUX_TOOLS_MAC_ADVISORY])
  })
})

describe("migrateProgrammaticSource — warnings", () => {
  test("custom mac.sign function warns instead of clobbering", () => {
    const result = run(`export default {\n  mac: {\n    sign: configuration => {},\n    identity: "Dev",\n  },\n}\n`)
    expect(result.warnings.some(w => w.includes("custom signing"))).toBe(true)
    expect(result.code).toContain("identity") // not moved
  })

  test("electronDownload dropped fields warn", () => {
    const result = run(`export default {\n  electronDownload: {\n    cache: "/tmp",\n    mirror: "https://m",\n  },\n}\n`)
    expect(result.warnings.some(w => w.includes("cache"))).toBe(true)
    expect(result.code).toContain("electronGet")
    expect(result.code).toContain("mirrorOptions")
  })
})

describe("migrateProgrammaticSource — empty GitHub tagNamePrefix", () => {
  test("is left as it is, with the advisory of migrateConfig, given once", () => {
    const src = `module.exports = {\n  publish: { provider: "github", tagNamePrefix: "" },\n  nsis: { publish: [{ provider: "github", tagNamePrefix: '' }] },\n}\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([])
    expect(result.advisories).toEqual([GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY])
    expect(result.advisories).toEqual(migrateConfig(objFromCjs(src)).advisories)
  })

  test("a second run keeps the empty prefix that vPrefixedTagName: false migrates to", () => {
    const first = run(`module.exports = { publish: { provider: "github", vPrefixedTagName: false }, win: { publish: [{ provider: "github", vPrefixedTagName: false }] } }\n`)
    expect(first.status).toBe("migrated")
    expect(first.advisories).toEqual([])
    const second = run(first.code)
    expect(second.status).toBe("no-op")
    expect(second.code).toBe(first.code)
    expect(objFromCjs(second.code)).toEqual({ publish: { provider: "github", tagNamePrefix: "" }, win: { publish: [{ provider: "github", tagNamePrefix: "" }] } })
    expect(second.advisories).toEqual([GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY])
  })

  test.each<[string, string, string]>([
    [
      "a config a function returns",
      "electron-builder.ts",
      `export default function config() {\n  return {\n    win: { publish: [{ provider: "github", vPrefixedTagName: false }] },\n  }\n}\n`,
    ],
    [
      "the configs of build() calls",
      "build.mjs",
      `import { build } from "electron-builder"\nconst config = { publish: { provider: "github", vPrefixedTagName: false } }\nawait build({ config })\nawait build({ config: { publish: { provider: "github", vPrefixedTagName: false } } })\n`,
    ],
    [
      "snapcraft.<base>.publish",
      "electron-builder.cjs",
      `module.exports = { snapcraft: { base: "core22", core22: { publish: { provider: "github", vPrefixedTagName: false } } } }\n`,
    ],
  ])("a second run keeps the empty prefix in %s", (_name, fileName, src) => {
    const first = run(src, fileName)
    expect(first.status).toBe("migrated")
    expect(first.code).not.toContain("vPrefixedTagName")
    expect(first.code).toContain('tagNamePrefix: ""')
    const second = run(first.code, fileName)
    expect(second.status).toBe("no-op")
    expect(second.code).toBe(first.code)
    expect(second.advisories).toContain(GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY)
  })

  test("in a v26 snap.publish it gives the advisory, and a vPrefixedTagName there is replaced as snap moves, so a second run keeps the empty prefix", () => {
    const empty = run(`module.exports = { snap: { base: "core22", publish: { provider: "github", tagNamePrefix: "" } } }\n`)
    expect(empty.warnings).toEqual([])
    expect(empty.advisories).toEqual([GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY])
    const src = `module.exports = {\n  snap: {\n    base: "core22",\n    publish: [\n      {\n        provider: "github",\n        vPrefixedTagName: false,\n      },\n    ],\n  },\n}\n`
    const first = run(src)
    expect(first.code).toBe(
      `module.exports = {\n  snapcraft: {\n    base: "core22",\n    publish: [\n      {\n        provider: "github",\n        tagNamePrefix: "",\n      },\n    ],\n    core22: {},\n  },\n}\n`
    )
    expect(objFromCjs(first.code)).toEqual(migrateConfig(objFromCjs(src)).migrated)
    expect(first.warnings).toEqual([])
    expect(first.advisories).toEqual([])
    const second = run(first.code)
    expect(second.status).toBe("no-op")
    expect(second.code).toBe(first.code)
    expect(second.advisories).toEqual([GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY])
  })

  test("a v26 snap.publish that migrate-schema cannot read moves as it is, with the warning the other sections get", () => {
    const result = run(`const publish = { provider: "github", vPrefixedTagName: false }\nmodule.exports = { snap: { base: "core22", publish } }\n`, "electron-builder.cjs")
    expect(evalCjs(result.code)).toEqual({ snapcraft: { base: "core22", publish: { provider: "github", vPrefixedTagName: false }, core22: {} } })
    expect(result.warnings).toEqual([
      `snap.publish is not an object or array literal, or has an entry that is not one, so migrate-schema cannot read it; if a GitHub entry there sets vPrefixedTagName, replace it with tagNamePrefix by hand ("v", or "" for vPrefixedTagName: false). See ${CONFIG_CHANGES_URL}#githuboptions-gitlaboptions-vprefixedtagname`,
    ])
  })
})

describe("migrateProgrammaticSource — v27 audit rules that stay manual", () => {
  // A platform-level asar replaces the root one in v27; copying the root options into it is left to the user.
  test("platform asarUnpack next to root-level asar options warns instead of rewriting", () => {
    const result = run(`module.exports = { asarUnpack: "root/**", mac: { asarUnpack: "m/**" } }\n`)
    expect(result.warnings.some(w => w.startsWith("mac.asar:"))).toBe(true)
    expect(objFromCjs(result.code).mac).toEqual({ asarUnpack: "m/**" })
  })

  test.each<[string, string]>([
    ["no asar of its own", `const base = {}\nmodule.exports = { mac: { ...base, asarUnpack: "m/**" } }\n`],
    ["after its asar: true", `const base = {}\nmodule.exports = { mac: { asar: true, ...base, asarUnpack: "m/**" } }\n`],
    ["after its asar: false", `const base = {}\nmodule.exports = { mac: { asar: false, ...base, asarUnpack: "m/**" } }\n`],
    ["next to a root asar: false", `const base = {}\nmodule.exports = { asar: false, mac: { ...base, asarUnpack: "m/**" } }\n`],
  ])("a platform asarUnpack is not moved when a spread may set the platform asar: %s", (_name, src) => {
    const result = run(src)
    expect(result.code).toBe(src)
    // the spread may set v26 signing options of mac too
    expect(result.warnings).toEqual([expect.stringMatching(/^mac\.asar: a spread or computed key in mac may set it\./), MAC_SECTION_SPREAD])
    expect(result.warnings[0]).toMatch(/ and move mac\.asarUnpack there manually\. See https:\/\/www\.electron\.build\/docs\/migration\/v27-config-changes#asar-options-asar$/)
  })

  test("shorthand or non-literal asar values are never rewritten", () => {
    const result = run(`const asar = { smartUnpack: false }\nmodule.exports = { asar, mac: { asarUnpack: "m/**" } }\n`)
    expect(result.warnings.some(w => w.startsWith("mac.asar:"))).toBe(true)
    expect(result.code).toContain(`mac: { asarUnpack: "m/**" }`)
  })

  test("squirrelWindows.customSquirrelVendorDir warns and is left in place", () => {
    const src = `module.exports = { squirrelWindows: { customSquirrelVendorDir: "./vendor" } }\n`
    const result = run(src)
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings.some(w => w.includes("toolsets.squirrel"))).toBe(true)
  })

  test("asar: true change log distinguishes a populated replacement from a removal", () => {
    const replaced = run(`module.exports = { asar: true, asarUnpack: "**/*.node" }\n`).changes.find(c => c.key === "asar")
    expect(replaced?.description).toBe("replaced asar: true with an asar object carrying unpack")
    const removed = run(`module.exports = { asar: true }\n`).changes.find(c => c.key === "asar")
    expect(removed?.description).toContain("removed redundant asar: true")
  })

  test("mac config without entitlements emits the entitlements advisory", () => {
    expect(run(`module.exports = { mac: { target: "dmg" } }\n`).advisories.some(a => a.includes("allow-jit"))).toBe(true)
    expect(run(`module.exports = { mac: { entitlements: "build/e.plist", entitlementsInherit: "build/ei.plist" } }\n`).advisories).toHaveLength(0)
    // nested code is signed with the default inherit entitlements, and a custom signer names no entitlements file
    expect(run(`module.exports = { mac: { entitlements: "build/e.plist" } }\n`).advisories).toEqual([MAC_ENTITLEMENTS_ADVISORY])
    expect(run(`module.exports = { mac: { sign: "./customSign.js" } }\n`).advisories).toEqual([MAC_ENTITLEMENTS_ADVISORY])
    expect(run(`module.exports = { mac: { identity: null } }\n`).advisories).toHaveLength(0)
  })
})

// The root-level asar options applied to every platform in v26, and the asar a platform sets replaces the root one in v27.
describe("migrateProgrammaticSource — root-level asar options and a platform that sets its own asar", () => {
  test.each<[string, string]>([
    ["asar: true", `module.exports = {\n  appId: "a",\n  asarUnpack: ["**/*.node"],\n  mac: { asar: true, asarUnpack: ["Resources/**"] },\n}\n`],
    [
      "asar objects",
      `module.exports = {\n  asar: { smartUnpack: true },\n  asarUnpack: "root/**",\n  disableSanityCheckAsar: true,\n  mac: { asar: true, asarUnpack: ["m/**"] },\n  win: { asar: {}, asarUnpack: "w/**" },\n  linux: { asar: false, asarUnpack: "x" },\n}\n`,
    ],
    [
      "an asar that sets unpack and disableIntegrity",
      `module.exports = {\n  "asar-unpack": "a",\n  disableAsarIntegrity: true,\n  masDev: { asar: { unpack: ["b"], disableIntegrity: false }, asarUnpack: "c" },\n}\n`,
    ],
    ["a root asar: false", `module.exports = {\n  asar: false,\n  asarUnpack: "root/**",\n  mac: { asar: { ordering: "o.txt" } },\n}\n`],
  ])("%s gets a copy of them, as migrateConfig folds them, and a second run changes nothing", (_name, src) => {
    const first = expectMigratesLikeMigrateConfig(src)
    const second = run(first.code, "electron-builder.cjs")
    expect(second.status).toBe("no-op")
    expect(second.code).toBe(first.code)
  })

  test("a second run changes nothing where a platform without its own asar is left to the user", () => {
    const src = `module.exports = {\n  asar: { smartUnpack: true },\n  asarUnpack: "root/**",\n  disableSanityCheckAsar: true,\n  mac: { asar: true, asarUnpack: ["m/**"] },\n  mas: { asarUnpack: ["mas/**"] },\n}\n`
    const first = run(src, "electron-builder.cjs")
    const { mas: _mas, ...expected } = migrateConfig(evalCjs(src)).migrated
    const { mas, ...migrated } = evalCjs(first.code)
    expect(migrated).toEqual(expected)
    expect(mas).toEqual({ asarUnpack: ["mas/**"] })
    expect(first.warnings).toEqual([expect.stringMatching(/^mas\.asar: mas\.asarUnpack is set alongside root-level asar options\. /)])
    const second = run(first.code, "electron-builder.cjs")
    expect(second.status).toBe("no-op")
    expect(second.warnings).toEqual(first.warnings)
  })

  test.each<[string, string]>([
    [
      "its asar is not a literal",
      `const macAsar = { smartUnpack: false }\nmodule.exports = { asarUnpack: ["a"], mac: { asar: macAsar, asarUnpack: ["m"] }, win: { asar: true } }\n`,
    ],
    ["the patterns to merge are not literals", `const extra = ["m"]\nmodule.exports = { asarUnpack: ["a"], mac: { asar: true, asarUnpack: extra }, win: { asar: true } }\n`],
    ["its asar is a shorthand", `const asar = true\nmodule.exports = { asarUnpack: ["a"], mac: { asar }, win: { asar: true } }\n`],
    ["the root asar is false", `const macAsar = {}\nmodule.exports = { asar: false, disableAsarIntegrity: true, mac: { asar: macAsar }, win: { asar: true } }\n`],
  ])("they stay in place, and no platform gets a copy, when one cannot take it: %s", (_name, src) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings[0]).toMatch(
      /^\[(asarUnpack|disableAsarIntegrity)\] were left in place: they applied to mac in v26, a platform-level asar replaces the root one in v27, and migrate-schema cannot copy them into mac\.asar; move them by hand\. See https:\/\/www\.electron\.build\/docs\/migration\/v27-config-changes#asar-options-asar$/
    )
    expect(result.warnings.slice(1).map(it => it.split(":")[0])).toEqual(["mac.asar", "win.asar"])
  })

  // The asar such a platform may set replaces the root one in v27; moving the root-level options without a copy in it would drop them for good.
  test.each<[string, string, string, string]>([
    [
      "a variable",
      `const mac = { asar: true }\nmodule.exports = {\n  npmRebuild: true,\n  asarUnpack: ["**/*.node"],\n  mac,\n}\n`,
      "mac",
      "mac is not an object literal and may set its own asar",
    ],
    [
      "a condition",
      `const portable = process.env.PORTABLE === "1"\nmodule.exports = {\n  npmRebuild: true,\n  asarUnpack: ["**/*.node"],\n  win: portable ? { asar: { smartUnpack: false } } : { target: "nsis" },\n}\n`,
      "win",
      "win is not an object literal and may set its own asar",
    ],
    [
      "a variable, next to a root asar: false",
      `const winCfg = { asar: true }\nmodule.exports = {\n  npmRebuild: true,\n  asar: false,\n  asarUnpack: ["**/*.node"],\n  disableSanityCheckAsar: true,\n  win: winCfg,\n}\n`,
      "win",
      "win is not an object literal and may set its own asar",
    ],
    [
      "a spread",
      `const base = { asar: { smartUnpack: true } }\nmodule.exports = {\n  npmRebuild: true,\n  asarUnpack: ["**/*.node"],\n  mac: { ...base, category: "public.app-category.developer-tools" },\n}\n`,
      "mac",
      "a spread or computed key may set mac.asar",
    ],
    [
      "a spread after its asar",
      `const base = { asar: { smartUnpack: false } }\nmodule.exports = {\n  npmRebuild: true,\n  disableAsarIntegrity: true,\n  mas: { asar: true, ...base },\n}\n`,
      "mas",
      "a spread or computed key may set mas.asar",
    ],
    [
      "a computed key",
      `const k = "asar"\nmodule.exports = {\n  npmRebuild: true,\n  asarUnpack: ["**/*.node"],\n  linux: { [k]: true },\n}\n`,
      "linux",
      "a spread or computed key may set linux.asar",
    ],
  ])("they stay in place when a platform may set its own asar that migrate-schema cannot read: %s", (_name, src, platform, reason) => {
    const first = run(src, "electron-builder.cjs")
    expect(first.status).toBe("migrated")
    const { npmRebuild, ...rest } = evalCjs(src)
    expect(evalCjs(first.code)).toEqual({ ...rest, nativeModules: { npmRebuild } })
    const kept = first.warnings.find(it => it.startsWith("["))
    expect(kept).toMatch(/^\[[a-zA-Z, ]+\] were left in place: they applied to (\w+) in v26, a platform-level asar replaces the root one in v27, and /)
    expect(kept).toContain(` they applied to ${platform} in v26, `)
    expect(kept).toContain(`, and ${reason}; move them by hand. See ${CONFIG_CHANGES_URL}#asar-options-asar`)
    const second = run(first.code, "electron-builder.cjs")
    expect(second.status).toBe("no-op")
    expect(second.code).toBe(first.code)
    expect(second.warnings).toContain(kept)
  })

  // v27 reads an asar set to null or undefined as unset: a platform takes the root asar
  test.each<[string, string]>([
    ["a platform asar: null next to root-level options", `module.exports = {\n  asarUnpack: ["r/**"],\n  linux: { asar: null },\n}\n`],
    ["a platform asar: undefined next to root-level options", `module.exports = {\n  asarUnpack: ["r/**"],\n  mac: { asar: undefined },\n}\n`],
    ["a platform asar: undefined next to a platform asarUnpack", `module.exports = {\n  mac: { asar: undefined, asarUnpack: ["m/**"] },\n}\n`],
    ["the root asar: undefined next to a platform asarUnpack", `module.exports = {\n  asar: undefined,\n  win: { asarUnpack: ["w/**"] },\n}\n`],
  ])("an asar set to null or undefined is read as unset: %s", (_name, src) => {
    const first = expectMigratesLikeMigrateConfig(src)
    expect(first.warnings).toEqual([])
    const second = run(first.code, "electron-builder.cjs")
    expect(second.status).toBe("no-op")
    expect(second.code).toBe(first.code)
  })

  // An earlier run may have moved the root-level options into asar and left the platform to the user; a root asar may also be set for v27.
  test.each<[string, string]>([
    ["asar.unpack", `module.exports = {\n  asar: {\n    unpack: ["**/*.node"],\n  },\n  mac: { asar: true, asarUnpack: ["Resources/**"] },\n}\n`],
    ["asar.disableSanityCheck", `module.exports = { asar: { disableSanityCheck: true, smartUnpack: true }, win: { asar: {}, asarUnpack: "w/**" } }\n`],
    ["asar.disableIntegrity", `module.exports = { asar: { disableIntegrity: true }, masDev: { asar: true, asarUnpack: "m/**" } }\n`],
    ["an asar a spread may add to", `const base = {}\nmodule.exports = { asar: { ...base }, linux: { asar: true, asarUnpack: "l/**" } }\n`],
    ["an asar that is not a literal", `const shared = { unpack: ["a"] }\nmodule.exports = { asar: shared, mac: { asar: { smartUnpack: false }, asarUnpack: "m/**" } }\n`],
  ])("a platform asarUnpack next to the root %s is left to the user", (_name, src) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([
      expect.stringMatching(/^(mac|win|masDev|linux)\.asar: \1\.asarUnpack is set alongside root-level asar options\. In v27 a platform-level asar replaces the root one/),
    ])
  })

  test("a platform asarUnpack next to a root asar without these options is moved", () => {
    expectMigratesLikeMigrateConfig(`module.exports = { asar: { smartUnpack: false }, mac: { asar: true, asarUnpack: "m/**" } }\n`)
  })
})

describe("migrateProgrammaticSource — nsis-web advisory", () => {
  test("nsis-web-only config is a no-op but still emits the advisory (code unchanged)", () => {
    const source = `export default {\n  win: { target: "nsis-web" },\n}\n`
    const result = run(source)
    expect(result.status).toBe("no-op")
    expect(result.advisories).toHaveLength(1)
    expect(result.advisories[0]).toMatch(/nsis-web/)
    expect(result.advisories[0]).toMatch(/disableWebInstaller = false/)
    expect(result.code).toBe(source)
  })

  test("advisory is emitted alongside a real migration (status 'migrated')", () => {
    const result = run(`export default {\n  electronCompile: true,\n  win: { target: "nsis-web" },\n}\n`)
    expect(result.status).toBe("migrated")
    expect(result.advisories).toHaveLength(1)
    expect(result.code).not.toContain("electronCompile")
  })

  test("array target form is detected", () => {
    const result = run(`export default {\n  win: { target: ["nsis", "nsis-web"] },\n}\n`)
    expect(result.advisories).toHaveLength(1)
  })

  test("object target form is detected", () => {
    const result = run(`export default {\n  win: { target: [{ target: "nsis-web", arch: "x64" }] },\n}\n`)
    expect(result.advisories).toHaveLength(1)
  })

  test("non-web target yields no advisory", () => {
    const result = run(`export default {\n  win: { target: "nsis" },\n}\n`)
    expect(result.advisories).toHaveLength(0)
    expect(result.status).toBe("no-op")
  })

  test("an ':arch' suffix, any letter case and a nested { target } are detected", () => {
    expectAdvisories(`{ win: { target: "nsis-web:ia32" } }`, [NSIS_WEB_ADVISORY])
    expectAdvisories(`{ win: { target: [{ target: "NSIS-Web", arch: "x64" }] } }`, [NSIS_WEB_ADVISORY])
    expectAdvisories(`{ target: { target: ["nsis-web"] } }`, [NSIS_WEB_ADVISORY])
  })

  test("a spread or computed key before win.target does not hide it; one after it may override it", () => {
    expectAdvisories(`{ win: { ...base, target: "nsis-web" } }`, [NSIS_WEB_ADVISORY], "const base = {}\n")
    expectAdvisories(`{ win: { [key]: "nsis", target: "nsis-web" } }`, [NSIS_WEB_ADVISORY], `const key = "target"\n`)
    expectAdvisories(`{ win: { target: "nsis-web", ...base } }`, [], "const base = {}\n")
    expectAdvisories(`{ win: { target: "nsis-web", [key]: "nsis" } }`, [], `const key = "target"\n`)
  })
})

describe("migrateProgrammaticSource — plain http feed advisory", () => {
  test.each([
    `{ publish: { provider: "generic", url: "http://updates.example.com/app" } }`,
    `{ win: { publish: [{ provider: "s3", bucket: "b", endpoint: "http://minio.lan:9000", accelerate: false }] } }`,
    `{ publish: { provider: "github", owner: "o", repo: "r", protocol: "http" } }`,
  ])("%s emits the advisory", body => expectAdvisories(body, [INSECURE_FEED_ADVISORY]))

  test.each([
    `{ publish: { provider: "generic", url: "https://updates.example.com/app" } }`,
    `{ publish: { provider: "generic", url: "http://localhost:8080/" } }`,
    `{ publish: { provider: "generic", url: process.env.FEED_URL } }`,
    `{ publish: { provider: "s3", bucket: "b", endpoint: "http://minio.lan:9000", accelerate: isProduction } }`,
  ])("%s emits nothing", body => expectAdvisories(body, [], "const isProduction = true\n"))
})

describe("migrateProgrammaticSource — updater advisories", () => {
  test.each<[string, string[]]>([
    [`module.exports = { nsis: { perMachine: true } }\n`, [NSIS_PER_MACHINE_UPDATE_ADVISORY]],
    [`export default {\n  win: { sign: { type: "signtool", sign: "./sign.js" } },\n}\n`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY]],
    [`export default {\n  publish: { provider: "generic", url: "https://u.example.com/?t=1" },\n}\n`, [FEED_QUERY_ADVISORY]],
  ])("an advisory-only config is a no-op and the code is unchanged: %s", (src, expected) => {
    const result = run(src)
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.advisories).toEqual(expected)
  })

  describe("per-machine NSIS", () => {
    test.each([`{ nsis: { oneClick: false, perMachine: true } }`, `{ nsisWeb: { perMachine: true } }`, `{ nsis: { perMachine: (true) }, nsisWeb: { perMachine: true } }`])(
      "%s emits the advisory",
      body => expectAdvisories(body, [NSIS_PER_MACHINE_UPDATE_ADVISORY])
    )

    test.each([`{ nsis: { perMachine: false }, nsisWeb: { perMachine: false } }`, `{ win: { target: "nsis" }, nsis: { oneClick: false } }`, `{ nsis: { perMachine: "true" } }`])(
      "%s emits nothing",
      body => expectAdvisories(body, [])
    )

    test("a non-literal perMachine, or one a later spread may override, is not read", () => {
      expectAdvisories(`{ nsis: { perMachine: process.env.PER_MACHINE === "1" } }`, [])
      expectAdvisories(`{ nsis: { perMachine } }`, [], "const perMachine = true\n")
      expectAdvisories(`{ nsisWeb: { perMachine: true, ...base } }`, [], "const base = {}\n")
      expectAdvisories(`{ nsisWeb: { ...base, perMachine: true } }`, [NSIS_PER_MACHINE_UPDATE_ADVISORY], "const base = {}\n")
      expectAdvisories(`{ nsis: options }`, [], "const options = { perMachine: true }\n")
    })
  })

  describe("custom Windows signing hook without publisherName", () => {
    test.each([
      `{ win: { sign: { type: "signtool", sign: "./sign.js" } } }`,
      `{ win: { sign: { type: "hsm", cryptoServiceProvider: "p", keyContainer: "k", sign: "./sign.js" } } }`,
      `{ win: { sign: { type: "pkcs11", pkcs11Module: "/m.so", pkcs11KeyUri: "pkcs11:object=k", sign: "./sign.js" } } }`,
      `{ win: { sign: { type: "signtool", sign: "./sign.js", certificateFile: null }, verifyUpdateCodeSignature: true } }`,
      `{ cscLink: "c.pfx", win: { sign: { type: "hsm", cryptoServiceProvider: "p", keyContainer: "k", sign: "./sign.js" } } }`,
      // a certificate in the config doesn't suppress it: a hook always needs publisherName
      `{ win: { sign: { type: "signtool", sign: "./sign.js", certificateFile: "c.pfx" } } }`,
      `{ win: { sign: { type: "signtool", sign: "./sign.js", certificateSubjectName: "Acme" } } }`,
      `{ win: { sign: { type: "hsm", cryptoServiceProvider: "p", keyContainer: "k", sign: "./sign.js", certificateSha1: "ABCDEF" } } }`,
      `{ win: { sign: { type: "signtool", sign: "./sign.js" }, cscLink: "c.pfx" } }`,
      `{ cscLink: "c.pfx", win: { sign: { type: "signtool", sign: "./sign.js" } } }`,
    ])("%s emits the advisory", body => expectAdvisories(body, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY]))

    test.each([
      `{ win: { sign: { type: "signtool", sign: "./sign.js", publisherName: "CN=Acme" } } }`,
      `{ win: { sign: { type: "signtool", sign: "./sign.js", publisherName: ["CN=Old", "CN=New"] } } }`,
      `{ win: { sign: { type: "signtool", sign: "./sign.js" }, verifyUpdateCodeSignature: false } }`,
      `{ win: { sign: { type: "signtool", sign: "./sign.js", certificateFile: "c.pfx", publisherName: "CN=Acme" } } }`,
      `{ win: { sign: { type: "signtool", sign: null } } }`,
      `{ win: { sign: { type: "signtool" } } }`,
    ])("%s emits nothing", body => expectAdvisories(body, []))

    // these get the missing publisherName advisory instead
    test.each([`{ win: { sign: { type: "signtool", sign: "./sign.js", publisherName: null } } }`, `{ win: { sign: false } }`])(
      "%s emits only the missing publisherName advisory",
      body => expectAdvisories(body, [WIN_MISSING_PUBLISHER_NAME_ADVISORY])
    )

    test("a v26 win.signtoolOptions.sign hook emits the advisory, and so does the migrated output", () => {
      for (const src of [
        `module.exports = { win: { signtoolOptions: { sign: "./sign.js", signingHashAlgorithms: ["sha256"] } } }\n`,
        `export default {\n  win: {\n    sign: null,\n    signtoolOptions: {\n      sign: "./sign.js",\n    },\n  },\n}\n`,
      ]) {
        const result = run(src)
        expect(result.status).toBe("migrated")
        expect(result.advisories).toEqual([WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY])
        expect(run(result.code).advisories).toEqual([WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY])
      }
    })

    test("a v26 hook is not flagged when signing was disabled, it has a publisherName, or win.sign is already set", () => {
      // (signing disabled: only the missing publisherName of the unsigned build is reported)
      expectAdvisories(`{ win: { signExecutable: false, signtoolOptions: { sign: "./sign.js" } } }`, [WIN_MISSING_PUBLISHER_NAME_ADVISORY])
      expectAdvisories(`{ win: { signAndEditExecutable: false, signtoolOptions: { sign: "./sign.js" } } }`, [WIN_MISSING_PUBLISHER_NAME_ADVISORY])
      expectAdvisories(`{ win: { signtoolOptions: { sign: "./sign.js", publisherName: "CN=Acme" } } }`, [])
      // a cscLink doesn't suppress it
      expectAdvisories(`{ cscLink: "c.pfx", win: { signtoolOptions: { sign: "./sign.js", type: "hsm" } } }`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY])
      expectAdvisories(`{ win: { sign: { type: "signtool", certificateFile: "c.pfx" }, signtoolOptions: { sign: "./sign.js" } } }`, [])
      // an unknown string-valued azureSignOptions field moves into additionalMetadata, and Azure wins over signtoolOptions
      expectAdvisories(`{ win: { azureSignOptions: { endpoint: "https://e/", sign: "./sign.js" } } }`, [])
      expectAdvisories(`{ win: { azureSignOptions: { endpoint: "https://e/" }, signtoolOptions: { sign: "./sign.js" } } }`, [])
      expectAdvisories(`{ win: { azureSignOptions: { endpoint: "https://e/", sign: signPath } } }`, [], `const signPath = "./sign.js"\n`)
    })

    test.each(["sign", "sign: customSign", "sign: async configuration => {}", "sign(configuration) {}", `sign: require("./sign")`, "sign: `./sign-${process.platform}.js`"])(
      "a function, imported or computed hook (%s) counts as a hook",
      hook => {
        const prelude = `const sign = require("./sign")\nconst customSign = sign\n`
        expectAdvisories(`{ win: { sign: { type: "signtool", ${hook} } } }`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY], prelude)
        expectAdvisories(`{ win: { signtoolOptions: { ${hook} } } }`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY], prelude)
      }
    )

    test("non-literal values that may suppress the advisory are not flagged", () => {
      const hook = `sign: "./sign.js"`
      expectAdvisories(`{ win: { sign: { type: "signtool", ${hook}, publisherName: process.env.PUBLISHER } } }`, [])
      expectAdvisories(`{ win: { sign: { type: "signtool", ${hook} }, verifyUpdateCodeSignature: !process.env.DEV } }`, [])
      expectAdvisories(`{ win: { sign: { ...base, type: "signtool", ${hook} } } }`, [], "const base = {}\n")
      expectAdvisories(`{ win: { sign: { type: "signtool", ${hook}, ...base } } }`, [], "const base = {}\n")
      expectAdvisories(`{ win: { ...base, sign: { type: "signtool", ${hook} } } }`, [], "const base = {}\n")
      expectAdvisories(`{ win: { sign: { type: "signtool", ${hook} }, ...base } }`, [], "const base = {}\n")
      expectAdvisories(`{ win: { sign: signConfig } }`, [], `const signConfig = { type: "signtool", ${hook} }\n`)
      expectAdvisories(`{ win: { signExecutable: process.env.SIGN === "1", signtoolOptions: { ${hook} } } }`, [])
      // a certificate or cscLink, literal or not, doesn't suppress it, and neither does a non-literal type
      expectAdvisories(`{ win: { sign: { type: "signtool", ${hook}, certificateFile: process.env.CERT_FILE } } }`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY])
      expectAdvisories(`{ cscLink: process.env.CSC_LINK, win: { sign: { type: "signtool", ${hook} } } }`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY])
      expectAdvisories(`{ cscLink: "c.pfx", win: { sign: { type: signType, ${hook} } } }`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY], `const signType = "signtool"\n`)
      expectAdvisories(`{ win: { sign: { type: signType, ${hook} } } }`, [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY], `const signType = "signtool"\n`)
    })

    test("an undefined value counts as absent, as it does for migrateConfig", () => {
      expectAdvisories(`{ win: { sign: { type: "signtool", sign: undefined } } }`, [])
      expectAdvisories(
        `{ cscLink: undefined, win: { sign: { type: "signtool", sign: "./sign.js", publisherName: undefined, certificateFile: undefined }, verifyUpdateCodeSignature: undefined } }`,
        [WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY]
      )
      expectAdvisories(`{ win: { sign: undefined, signExecutable: undefined, azureSignOptions: undefined, signtoolOptions: { sign: "./sign.js" } } }`, [
        WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY,
      ])
    })
  })

  describe("generic publish url with a query string", () => {
    test.each([
      `{ publish: { provider: "generic", url: "https://u.example.com/?token=t" } }`,
      `{ publish: [{ provider: "github", owner: "o", repo: "r" }, { provider: "generic", url: "https://u.example.com/feed?key=k" }] }`,
      `{ win: { publish: { provider: "generic", url: "https://u.example.com/win?key=k" } } }`,
      `{ nsis: { publish: [{ provider: "generic", url: "https://u.example.com/?key=k" }] } }`,
      `{ linux: { publish: [{ provider: "generic", url: "https://u.example.com/?key=\${env.KEY}" }] } }`,
      `{ snap: { base: "custom", publish: { provider: "generic", url: "https://u.example.com/?key=k" } } }`,
      // a v26 snap's publish moves to snapcraft.publish, whatever its base
      `{ snap: { base: "core22", publish: { provider: "generic", url: "https://u.example.com/?key=k" } } }`,
    ])("%s emits the advisory", body => expectAdvisories(body, [FEED_QUERY_ADVISORY]))

    test.each([
      `{ publish: { provider: "generic", url: "https://u.example.com/app" } }`,
      `{ publish: { provider: "generic" } }`,
      `{ publish: ["github", "generic"] }`,
      `{ publish: null, win: { publish: [null] } }`,
      `{ publish: [{ provider: "s3", bucket: "b", endpoint: "https://s3.example.com/?x=1" }, { provider: "custom", url: "https://u.example.com/?t=1" }] }`,
      // snapcraft.<base>.publish is not read by the snap target, nor by migrateConfig's feed-query check
      `{ snapcraft: { base: "core22", core22: { publish: { provider: "generic", url: "https://u.example.com/?key=k" } } } }`,
    ])("%s emits nothing", body => expectAdvisories(body, []))

    test("a non-literal url or provider is not read; a '?' in a template's static text is", () => {
      expectAdvisories('{ publish: { provider: "generic", url: `https://u.example.com/?token=${process.env.TOKEN}` } }', [FEED_QUERY_ADVISORY])
      expectAdvisories('{ publish: { provider: "generic", url: `${process.env.FEED_URL}/app` } }', [])
      expectAdvisories(`{ publish: { provider: "generic", url: process.env.FEED_URL } }`, [])
      expectAdvisories(`{ publish: { provider, url: "https://u.example.com/?t=1" } }`, [], `const provider = "generic"\n`)
      expectAdvisories(`{ publish: { provider: "generic", url: "https://u.example.com/?t=1", ...base } }`, [], "const base = {}\n")
      expectAdvisories(`{ publish: { ...base, provider: "generic", url: "https://u.example.com/?t=1" } }`, [FEED_QUERY_ADVISORY], "const base = {}\n")
      expectAdvisories(`{ win: { publish: { provider: "generic", url: "https://u.example.com/?t=1" }, ...base } }`, [], "const base = {}\n")
      expectAdvisories(`{ win: { ...base, publish: { provider: "generic", url: "https://u.example.com/?t=1" } } }`, [FEED_QUERY_ADVISORY], "const base = {}\n")
      // a snap next to snapcraft is removed, whatever it holds: v26 ignored it
      const snapcraft = `snapcraft: { publish: { provider: "generic", url: "https://u.example.com/?t=1" } }`
      expectAdvisories(`{ snap: { base: "custom", ...base }, ${snapcraft} }`, [FEED_QUERY_ADVISORY], "const base = {}\n")
      expectAdvisories(`{ snap: { ...base, base: "custom", publish: { provider: "github" } }, ${snapcraft} }`, [FEED_QUERY_ADVISORY], "const base = {}\n")
      expectAdvisories(`{ publish: [...base, { provider: "generic", url: "https://u.example.com/?t=1" }] }`, [FEED_QUERY_ADVISORY], "const base = []\n")
    })
  })
})

describe("migrateProgrammaticSource — win.sign.publisherName that is not a distinguished name", () => {
  test.each([
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: "Acme Corp" } } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: "CN=" } } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: ["CN=Acme Corp, O=Acme Corp", "Old Corp"] } } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: ("Acme Corp" as string) } } }`,
    '{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: `Acme Corp` } } }',
    `{ win: { signtoolOptions: { certificateFile: "c.pfx", publisherName: "Acme" } } }`,
    `{ win: { azureSignOptions: { endpoint: "https://e/", publisherName: "Acme" } } }`,
  ])("%s emits the advisory", body => expectAdvisories(body, [WIN_PUBLISHER_NAME_DN_ADVISORY]))

  test.each([
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: "CN=Acme Corp, O=Acme Corp, C=US" } } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: "CN=Acme Corp" } } }`,
    '{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: [`CN=Acme Corp`, "O=Old Corp"] } } }',
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx" } } }`,
    // a value the AST cannot read is skipped
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: process.env.PUBLISHER } } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: [process.env.PUBLISHER] } } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx" }, signtoolOptions: { publisherName: "Acme" } } }`,
  ])("%s emits nothing", body => expectAdvisories(body, []))
})

describe("migrateProgrammaticSource — Windows build without a publisherName", () => {
  test.each([
    `{ win: { sign: false } }`,
    `{ win: { sign: null } }`,
    `{ win: { sign: (false as const) } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: null } } }`,
    `{ win: { sign: { type: "azure", endpoint: "https://e/", publisherName: null } } }`,
    `{ win: { signExecutable: false } }`,
    `{ win: { signAndEditExecutable: false, signtoolOptions: { publisherName: "Acme" } } }`,
    `{ win: { signtoolOptions: { certificateFile: "c.pfx", publisherName: null } } }`,
    `{ win: { sign: false, verifyUpdateCodeSignature: true } }`,
  ])("%s emits the advisory", body => expectAdvisories(body, [WIN_MISSING_PUBLISHER_NAME_ADVISORY]))

  test.each([
    `{ win: { sign: false, verifyUpdateCodeSignature: false } }`,
    `{ win: { sign: { type: "signtool", publisherName: null }, verifyUpdateCodeSignature: false } }`,
    // a value the AST cannot read may be false
    `{ win: { sign: false, verifyUpdateCodeSignature: !process.env.VERIFY } }`,
    `{ win: { sign: process.env.SIGN ? undefined : false } }`,
    `{ win: { signExecutable: process.env.SIGN === "1" } }`,
    `{ win: { sign: { type: "signtool", publisherName: process.env.PUBLISHER } } }`,
    `{ win: { sign: { type: "signtool", publisherName: ["CN=Acme"] } } }`,
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx" } } }`,
    `{ win: { target: "nsis" } }`,
    `{}`,
    // win.sign is set, so signExecutable: false does not migrate to win.sign: false
    `{ win: { sign: { type: "signtool", certificateFile: "c.pfx" }, signExecutable: false } }`,
  ])("%s emits nothing", body => expectAdvisories(body, []))
})

describe("migrateProgrammaticSource — advisories match migrateConfig (parity)", () => {
  const hook = { type: "signtool", sign: "./sign.js" }
  const feed = { provider: "generic", url: "https://u.example.com/?token=t" }
  const configs: Record<string, Record<string, any>> = {
    empty: {},
    allFive: { win: { target: "nsis-web", sign: hook }, nsisWeb: { perMachine: true }, mac: { target: "dmg" }, publish: feed },
    nsisWebWinTarget: { win: { target: "nsis-web" } },
    nsisWebRootTarget: { target: "nsis-web" },
    nsisWebArchAndCase: { win: { target: ["nsis", { target: "NSIS-Web:ia32" }] } },
    nsisWebNestedObject: { win: { target: { target: ["nsis-web"] } } },
    nsisWebUnderLinux: { linux: { target: "nsis-web" } },
    nsisOnly: { win: { target: "nsis" } },
    nsisWebNullAndDeepObject: { win: { target: [null, { target: { target: "nsis-web" } }] } },
    macDefault: { mac: { target: "dmg" } },
    macV26Entitlements: { mac: { entitlements: "build/e.plist", entitlementsInherit: "build/ei.plist" } },
    macV27Entitlements: { mas: { sign: { entitlements: "build/e.plist", entitlementsInherit: "build/ei.plist" } } },
    macEntitlementsAcrossLocations: { mac: { entitlementsInherit: "ei.plist", sign: { entitlements: "e.plist" } } },
    // nested code is signed with the default inherit entitlements
    macEntitlementsWithoutInherit: { mac: { sign: { entitlements: "build/e.plist" } } },
    masEntitlementsInheritNull: { mas: { entitlements: "build/e.plist", entitlementsInherit: null } },
    // the v26 location is moved over sign
    macV26EntitlementsInheritNullOverSign: { mac: { entitlementsInherit: null, sign: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } } },
    macIdentityNull: { masDev: { identity: null } },
    macIdentityOverSignIdentityNull: { mac: { identity: "Developer ID Application: X", sign: { identity: null } } },
    // a custom signer names no entitlements file; sign: null and sign: undefined set no custom signer
    macCustomSigner: { mac: { sign: "./sign.js" } },
    macSignNullNextToBothFiles: { mac: { sign: null, entitlements: "e.plist", entitlementsInherit: "ei.plist" } },
    macSignUndefinedNextToBothFiles: { mac: { sign: undefined, entitlements: "e.plist", entitlementsInherit: "ei.plist" } },
    masDefault: { mas: { hardenedRuntime: false } },
    masDevCustomSigner: { masDev: { sign: "./sign.js" } },
    macAndMasDevDefault: { mac: { target: "dmg" }, masDev: { type: "development" } },
    // a mas build reads the sign of mac and mas, a masDev build that of masDev too
    masCascadeBothFilesInMac: { mac: { sign: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } }, mas: { provisioningProfile: "p.provisionprofile" } },
    masDevCascadeIdentityNull: { mac: { identity: null }, masDev: { type: "development" } },
    masCascadeOneFileEach: { mac: { entitlements: "e.plist" }, mas: { entitlementsInherit: "ei.plist" } },
    masCascadeCustomSignerReplacesMac: { mac: { entitlements: "e.plist", entitlementsInherit: "ei.plist" }, mas: { sign: "./sign.js" } },
    masCascadeObjectReplacesMacSigner: { mac: { sign: "./sign.js" }, mas: { sign: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } } },
    masDevCascadeInheritNull: { mac: { entitlements: "e.plist", entitlementsInherit: "ei.plist" }, masDev: { entitlementsInherit: null } },
    // the build reads undefined and "" as unset: deepAssign skips undefined, and "" replaces the file before it
    macEntitlementsUndefined: { mac: { entitlements: undefined, entitlementsInherit: "ei.plist" } },
    macV26EntitlementsUndefinedNextToSign: { mac: { entitlements: undefined, sign: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } } },
    masEntitlementsInheritUndefinedKeepsMac: { mac: { entitlements: "e.plist", entitlementsInherit: "ei.plist" }, mas: { entitlementsInherit: undefined } },
    masIdentityUndefinedKeepsMacIdentityNull: { mac: { identity: null }, mas: { identity: undefined } },
    macEntitlementsEmpty: { mac: { entitlements: "", entitlementsInherit: "ei.plist" } },
    masEntitlementsInheritEmptyOverMac: { mac: { entitlements: "e.plist", entitlementsInherit: "ei.plist" }, mas: { entitlementsInherit: "" } },
    // the signing options of a mas / masDev section next to a custom signer it inherits stay in place, outside the sign its build reads
    masFieldsNextToInheritedCustomSigner: { mac: { sign: "./sign.js" }, mas: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } },
    masDevFieldsNextToMasCustomSigner: { mas: { sign: "./mas-sign.js" }, masDev: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } },
    masIdentityNullNextToInheritedCustomSigner: { mac: { sign: "./sign.js" }, mas: { identity: null } },
    masIdentityNullPassesCustomSignerToMasDev: { mac: { sign: "./sign.js" }, mas: { identity: null }, masDev: { identity: "Dev ID" } },
    masSignNullNextToInheritedCustomSigner: { mac: { sign: "./sign.js" }, mas: { sign: null } },
    nsisPerMachine: { win: { target: "nsis" }, nsis: { perMachine: true } },
    nsisWebPerMachine: { nsisWeb: { perMachine: true } },
    perMachineFalse: { nsis: { perMachine: false }, nsisWeb: { perMachine: false } },
    perMachineString: { nsis: { perMachine: "true" } },
    perMachineNsisNull: { nsis: null, nsisWeb: { perMachine: true } },
    perMachineUnderWin: { win: { nsis: { perMachine: true } } },
    hookSigntool: { win: { sign: hook } },
    hookHsm: { win: { sign: { type: "hsm", cryptoServiceProvider: "p", keyContainer: "k", sign: "./sign.js" } } },
    hookPkcs11: { win: { sign: { type: "pkcs11", pkcs11Module: "/m.so", pkcs11KeyUri: "pkcs11:object=k", sign: "./sign.js" } } },
    hookNoType: { cscLink: "c.pfx", win: { sign: { sign: "./sign.js" } } },
    hookVerifyTrue: { win: { sign: hook, verifyUpdateCodeSignature: true } },
    hookVerifyFalse: { win: { sign: hook, verifyUpdateCodeSignature: false } },
    hookPublisherName: { win: { sign: { ...hook, publisherName: "CN=Acme" } } },
    hookPublisherNameNull: { win: { sign: { ...hook, publisherName: null } } },
    hookPublisherNameArray: { win: { sign: { ...hook, publisherName: ["CN=Old", "CN=New"] } } },
    publisherNameBare: { win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: "Acme" } } },
    publisherNameCnOnly: { win: { sign: { ...hook, publisherName: "CN=Acme" } } },
    publisherNameEmptyValue: { win: { sign: { ...hook, publisherName: "CN=" } } },
    publisherNameArrayMixed: { win: { sign: { type: "hsm", cryptoServiceProvider: "p", keyContainer: "k", publisherName: ["CN=Acme", "Old"] } } },
    publisherNameNotString: { win: { sign: { type: "signtool", publisherName: 42 } } },
    publisherNameV26Azure: { win: { azureSignOptions: { endpoint: "https://e/", publisherName: "Acme" } } },
    publisherNameV26AzureValid: { win: { azureSignOptions: { endpoint: "https://e/", publisherName: "CN=Acme" } } },
    publisherNameV26SignExecutableFalse: { win: { signExecutable: false, signtoolOptions: { publisherName: "Acme" } } },
    hookCertificateFile: { win: { sign: { ...hook, certificateFile: "c.pfx" } } },
    hookCertificateFileNull: { win: { sign: { ...hook, certificateFile: null } } },
    hookCertificateSubjectName: { win: { sign: { ...hook, certificateSubjectName: "Acme" } } },
    hookCertificateSha1: { win: { sign: { ...hook, certificateSha1: "ABCDEF" } } },
    hookWinCscLink: { win: { sign: hook, cscLink: "c.pfx" } },
    hookRootCscLink: { cscLink: "c.pfx", win: { sign: hook } },
    hookRootCscLinkNull: { cscLink: null, win: { sign: hook } },
    hookRootCscLinkHsm: { cscLink: "c.pfx", win: { sign: { type: "hsm", cryptoServiceProvider: "p", keyContainer: "k", sign: "./sign.js" } } },
    hookNull: { win: { sign: { type: "signtool", sign: null } } },
    hookNumber: { win: { sign: { type: "signtool", sign: 1 } } },
    signFalse: { win: { sign: false } },
    signNull: { win: { sign: null } },
    v26Signtool: { win: { signtoolOptions: { sign: "./sign.js", signingHashAlgorithms: ["sha256"] } } },
    v26SigntoolPublisherName: { win: { signtoolOptions: { sign: "./sign.js", publisherName: "CN=Acme" } } },
    v26SigntoolTypeForced: { cscLink: "c.pfx", win: { signtoolOptions: { sign: "./sign.js", type: "hsm" } } },
    v26SignNull: { win: { sign: null, signtoolOptions: { sign: "./sign.js" } } },
    winSignFalse: { win: { sign: false } },
    winSignNullAlone: { win: { sign: null } },
    winSignFalseOptedOut: { win: { sign: false, verifyUpdateCodeSignature: false } },
    winPublisherNameNull: { win: { sign: { type: "signtool", certificateFile: "c.pfx", publisherName: null } } },
    v26SigntoolPublisherNameNull: { win: { signtoolOptions: { certificateFile: "c.pfx", publisherName: null } } },
    v26SignNullPublisherNameNull: { win: { sign: null, signtoolOptions: { publisherName: null } } },
    v26SignExecutableFalse: { win: { signExecutable: false, signtoolOptions: { sign: "./sign.js" } } },
    v26SignAndEditFalse: { win: { signAndEditExecutable: false, signtoolOptions: { sign: "./sign.js" } } },
    v26SignExecutableTrue: { win: { signExecutable: true, signtoolOptions: { sign: "./sign.js" } } },
    v26SignExecutableFalseV27Sign: { win: { signExecutable: false, sign: hook } },
    v26SignAlreadySet: { win: { sign: { type: "signtool", certificateFile: "c.pfx" }, signtoolOptions: { sign: "./sign.js" } } },
    v26AzureStringHook: { win: { azureSignOptions: { endpoint: "https://e/", sign: "./sign.js" } } },
    v26AzureWinsOverSigntool: { win: { azureSignOptions: { endpoint: "https://e/" }, signtoolOptions: { sign: "./sign.js" } } },
    v26AzureNull: { win: { azureSignOptions: null, signtoolOptions: { sign: "./sign.js" } } },
    v26SignFalse: { win: { sign: false, signtoolOptions: { sign: "./sign.js" } } },
    v26SignTrue: { win: { sign: true, signtoolOptions: { sign: "./sign.js" } } },
    v26SignSetIgnoresLegacyPublisherName: { win: { sign: { sign: "./sign.js" }, signtoolOptions: { publisherName: "CN=Acme" } } },
    v26WinCscLink: { win: { signtoolOptions: { sign: "./sign.js" }, cscLink: "c.pfx" } },
    v26SignExecutableNull: { win: { signExecutable: null, signtoolOptions: { sign: "./sign.js" } } },
    v26Undefined: { win: { sign: undefined, signExecutable: undefined, azureSignOptions: undefined, signtoolOptions: { sign: "./sign.js" } } },
    hookAzureType: { win: { sign: { type: "azure", sign: "./sign.js" } } },
    hookEmptyString: { win: { sign: { sign: "" } } },
    hookPublisherNameEmpty: { win: { sign: { sign: "./sign.js", publisherName: "" } } },
    hookVerifyString: { win: { sign: hook, verifyUpdateCodeSignature: "false" } },
    hookUndefined: { win: { sign: { type: "signtool", sign: undefined } } },
    hookUndefinedSuppressors: { cscLink: undefined, win: { sign: { ...hook, publisherName: undefined, certificateFile: undefined }, verifyUpdateCodeSignature: undefined } },
    feedRootObject: { publish: feed },
    feedRootArray: { publish: [{ provider: "github", owner: "o", repo: "r" }, feed] },
    feedPlatform: { mac: { entitlements: "e.plist", entitlementsInherit: "ei.plist", publish: feed } },
    feedTargetSection: { nsis: { publish: [feed] } },
    feedMacro: { linux: { publish: [{ provider: "generic", url: "https://u.example.com/?key=${env.KEY}" }] } },
    feedNoQuery: { publish: { provider: "generic", url: "https://u.example.com/app" } },
    feedNoUrl: { publish: { provider: "generic" } },
    feedStrings: { publish: ["github", "generic"] },
    feedNulls: { publish: null, win: { publish: [null] } },
    feedOtherProviders: {
      publish: [
        { provider: "s3", endpoint: "https://s3.example.com/?x=1" },
        { provider: "custom", url: "https://u.example.com/?t=1" },
      ],
    },
    feedSnapCore22: { snap: { base: "core22", publish: feed } },
    feedSnapNoBase: { snap: { publish: feed } },
    feedSnapCustom: { snap: { base: "custom", publish: feed } },
    feedSnapCustomKeepsSnapcraft: { snap: { base: "custom" }, snapcraft: { publish: feed } },
    feedSnapCustomReplacesSnapcraft: { snap: { base: "custom", publish: { provider: "github" } }, snapcraft: { publish: feed } },
    feedSnapcraftNextToSnap: { snap: { base: "core22" }, snapcraft: { publish: feed } },
    feedSnapNotObject: { snap: "x", snapcraft: { publish: feed } },
    feedSnapCustomPublishNull: { snap: { base: "custom", publish: null }, snapcraft: { publish: feed } },
    feedSnapCustomPublishUndefined: { snap: { base: "custom", publish: undefined }, snapcraft: { publish: feed } },
    feedSnapcraftBaseSection: { snapcraft: { core22: { publish: feed } } },
    // v26 ignored a snap next to snapcraft, and migrateConfig removes it
    feedSnapIgnoredNextToSnapcraft: { snap: { base: "core22", publish: feed }, snapcraft: { base: "core22" } },
    feedAnySection: { directories: { output: "dist" }, extraMetadata: { publish: feed } },
    feedNestedArray: { publish: [[feed]] },
    feedProviderCase: { publish: { provider: "Generic", url: feed.url } },
    githubEmptyTagNamePrefix: { publish: { provider: "github", tagNamePrefix: "" }, nsis: { publish: [{ provider: "github", tagNamePrefix: "" }] } },
    githubEmptyTagNamePrefixInSnap: { snap: { base: "core22", publish: { provider: "github", tagNamePrefix: "" } } },
    emptyTagNamePrefixInSnapNotAdvised: {
      snap: {
        base: "core22",
        publish: [
          { provider: "github", tagNamePrefix: "", vPrefixedTagName: false },
          { provider: "custom", tagNamePrefix: "" },
        ],
      },
    },
    githubEmptyTagNamePrefixWithVPrefixedTagName: { publish: { provider: "github", tagNamePrefix: "", vPrefixedTagName: false } },
    pdbFilesFlat: { extends: "./base.json", includePdb: false, files: ["**/*", "native/*.pdb"] },
    pdbFilesBraces: { includePdb: true, fileOptions: { files: ["dist/**/*", "native/*.{node,pdb}"], excludedExts: "default" } },
    pdbFilesString: { files: "**/*.pdb", fileOptions: null },
    pdbFilesFileSets: {
      win: { files: [{ filter: ["**/*.pdb", "!x.pdb"] }, { from: "native", filter: "*.pdb" }] },
      linux: { fileOptions: { files: { from: ".", to: "x", filter: "addon.pdb" } } },
      masDev: {
        fileOptions: {
          files: [
            { from: null, filter: "m.pdb" },
            { from: undefined, filter: ["u.pdb"] },
          ],
        },
      },
    },
    pdbFilesAppDirFrom: { files: [{ from: "./", filter: "a.pdb" }], win: { files: [{ from: "", filter: ["b.pdb"] }] }, linux: { files: [{ from: "./.", filter: "c.pdb" }] } },
    pdbFilesNotNamed: { files: ["**/*", "!**/*.pdb", "**/*.pdbx", "**/*.d.ts"], mas: { files: [{ from: "native", filter: "*.pdb" }], fileOptions: { extraFiles: ["*.pdb"] } } },
    pdbFilesFlatDropped: { files: ["native/*.pdb"], fileOptions: { files: ["**/*"] } },
    // emitted where the key is removed, before the advisories of the other rules
    linuxToolsMacWithNsisWeb: { toolsets: { linuxToolsMac: "1.1.1" }, win: { target: "nsis-web" } },
    pdbFilesFileOptionsNotObject: { files: ["native/*.pdb"], fileOptions: ["x"] },
    forceCodeSigning: { forceCodeSigning: true },
    forceCodeSigningWin: { win: { forceCodeSigning: true } },
    forceCodeSigningFalse: { forceCodeSigning: false, linux: { forceCodeSigning: "true" } },
    macNotarizeTrue: { forceCodeSigning: true, mac: { notarize: true, sign: { identity: null } } },
    // the build reads notarize of the mac section only
    macNotarizeNotTrue: { mac: { notarize: false, sign: { identity: null } }, mas: { notarize: true, sign: { identity: null } }, masDev: { notarize: true, identity: null } },
    v26AllButEntitlements: {
      snap: { base: "custom", publish: feed },
      win: { signtoolOptions: { sign: "./sign.js" }, target: "nsis-web:x64", signExecutable: true },
      nsisWeb: { perMachine: true },
      mac: { target: "dmg", entitlements: "e.plist", entitlementsInherit: "ei.plist", hardenedRuntime: true },
      asarUnpack: ["x"],
    },
  }

  /** JS source for `config`, keeping the `undefined` values that JSON.stringify drops. */
  const toSource = (config: Record<string, any>) =>
    JSON.stringify(config, (_key, value) => (value === undefined ? "__undefined__" : value), 2).replace(/"__undefined__"/g, "undefined")

  test.each(Object.entries(configs))("%s", (_name, config) => {
    expectAdvisories(toSource(config), migrateConfig(config).advisories)
  })

  test.each<[string, (body: string) => string, string]>([
    ["export =", body => `export = ${body}\n`, "electron-builder.ts"],
    ["exports.default", body => `exports.default = ${body}\n`, "electron-builder.js"],
    ["a const with satisfies", body => `const config = ${body} satisfies Configuration\nexport default config\n`, "electron-builder.ts"],
    ["an async arrow function", body => `module.exports = async () => (${body})\n`, "electron-builder.js"],
    ["a function with a single return", body => `export default function () {\n  return ${body}\n}\n`, "electron-builder.mts"],
    ["build({ config })", body => `import { build } from "electron-builder"\nawait build({ config: ${body} })\n`, "build.mjs"],
  ])("the whole table gives the same advisories through %s", (_form, wrap, fileName) => {
    for (const [name, config] of Object.entries(configs)) {
      expect({ name, advisories: run(wrap(toSource(config)), fileName).advisories }).toEqual({ name, advisories: migrateConfig(config).advisories })
    }
  })

  test("the table triggers and skips every advisory", () => {
    const results = Object.values(configs).map(config => migrateConfig(config).advisories)
    const pdbFilesAdvisories = results.map(it => it.filter(advisory => advisory.startsWith("files patterns that name .pdb files detected")))
    expect(pdbFilesAdvisories.filter(it => it.length > 0)).toHaveLength(5)
    for (const advisory of [
      NSIS_WEB_ADVISORY,
      MAC_ENTITLEMENTS_ADVISORY,
      MAS_ENTITLEMENTS_ADVISORY,
      NSIS_PER_MACHINE_UPDATE_ADVISORY,
      WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY,
      WIN_PUBLISHER_NAME_DN_ADVISORY,
      FEED_QUERY_ADVISORY,
      GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY,
      FORCE_CODE_SIGNING_ADVISORY,
      MAC_NOTARIZE_TRUE_ADVISORY,
    ]) {
      expect(results.some(it => it.includes(advisory))).toBe(true)
      expect(results.some(it => !it.includes(advisory))).toBe(true)
    }
    expect(results.find(it => it.length === 5)).toEqual([
      NSIS_WEB_ADVISORY,
      MAC_ENTITLEMENTS_ADVISORY,
      NSIS_PER_MACHINE_UPDATE_ADVISORY,
      WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY,
      FEED_QUERY_ADVISORY,
    ])
  })
})

describe("migrateProgrammaticSource — forceCodeSigning advisory", () => {
  // mas and masDev apply their forceCodeSigning to the Mac App Store targets
  test.each([
    `{ mas: { forceCodeSigning: true, sign: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } } }`,
    `{ masDev: { forceCodeSigning: (true), sign: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } } }`,
  ])("%s emits the advisory", body => {
    expectAdvisories(body, [FORCE_CODE_SIGNING_ADVISORY])
  })

  test.each([`{ forceCodeSigning: process.env.SIGN === "1" }`, `{ win: { forceCodeSigning: true, ...base } }`, `{ linux: base }`])("%s is not read as true", body => {
    expectAdvisories(body, [], "const base = { forceCodeSigning: true }\n")
  })
})

describe("migrateProgrammaticSource — mac.notarize: true advisory", () => {
  test.each([`{ mac: { notarize: true, identity: null } }`, `{ mac: { notarize: (true), sign: { identity: null } } }`])("%s emits the advisory", body => {
    expectAdvisories(body, [MAC_NOTARIZE_TRUE_ADVISORY])
  })

  test.each([`{ mac: { notarize: process.env.NOTARIZE === "1", identity: null } }`, `{ mac: { identity: null, notarize: true, ...base } }`, `{ mac: shared }`])(
    "%s is not read as true",
    body => {
      expectAdvisories(body, [], "const base = {}\nconst shared = { notarize: true, identity: null }\n")
    }
  )
})

describe("migrateProgrammaticSource — default-entitlements advisory", () => {
  // a custom signer names no entitlements file; a JS config usually passes a function or an imported module
  test.each([
    "{ mac: { sign: customSign } }",
    '{ mac: { sign: require("./sign.js") } }',
    "{ mac: { async sign(configuration) {} } }",
    "{ mac: { sign: async configuration => {} } }",
    "{ mac: { sign: `./sign-${process.platform}.js` } }",
  ])("the custom signer of %s gets the advisory", body => {
    expectAdvisories(body, [MAC_ENTITLEMENTS_ADVISORY], "const customSign = async () => {}\n")
  })

  test.each<[string, string[]]>([
    ["{ masDev: { sign: customSign } }", [MAS_ENTITLEMENTS_ADVISORY]],
    ['{ mac: { sign: customSign }, mas: { sign: { entitlements: "e.plist", entitlementsInherit: "ei.plist" } } }', [MAC_ENTITLEMENTS_ADVISORY]],
    ['{ mac: { entitlements: "e.plist", entitlementsInherit: "ei.plist" }, masDev: { sign: customSign } }', [MAS_ENTITLEMENTS_ADVISORY]],
  ])("a custom signer counts for the sections whose build reads it: %s", (body, expected) => {
    expectAdvisories(body, expected, "const customSign = async () => {}\n")
  })

  // a getter names a file, as the string it returns does for migrateConfig
  test("an entitlements getter names a file", () => {
    expectAdvisories('{ mac: { get entitlements() { return "e.plist" }, entitlementsInherit: "ei.plist" } }', [])
  })
})

describe("migrateProgrammaticSource — removed customNsisBinary / customNsisResources", () => {
  const url = "https://downloads.example.com/nsisbi.7z?token=s3cr3t-token"
  const checksum = "374cfc092fd1bd1898472df627549ecc165b0d6ba88e82deba085673aec95336"

  test("debugLogging moves to installerDebugLogging and the emptied customNsisBinary is removed", () => {
    const result = run(`module.exports = {\n  nsis: {\n    customNsisBinary: { url: null, debugLogging: true },\n    oneClick: false,\n  },\n}\n`, "electron-builder.cjs")
    expect(result.status).toBe("migrated")
    expect(result.code).toBe(`module.exports = {\n  nsis: {\n    installerDebugLogging: true,\n    oneClick: false,\n  },\n}\n`)
    expect(result.warnings).toHaveLength(0)
  })

  test("a custom bundle is kept and reported without its values; debugLogging still moves", () => {
    const src = `export default {\n  nsisWeb: {\n    customNsisBinary: {\n      url: "${url}",\n      checksum: "${checksum}",\n      debugLogging: true,\n    },\n  },\n}\n`
    const result = run(src)
    expect(result.code).toBe(
      `export default {\n  nsisWeb: {\n    installerDebugLogging: true,\n    customNsisBinary: {\n      url: "${url}",\n      checksum: "${checksum}",\n    },\n  },\n}\n`
    )
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain("`nsisWeb.customNsisBinary` was replaced by `toolsets.nsis`")
    expect(result.warnings[0]).not.toContain(url)
    expect(result.warnings[0]).not.toContain(checksum)
  })

  test("customNsisResources and a non-literal customNsisBinary are kept and reported; nothing is rewritten", () => {
    const src = `const bin = require("./nsis-bin.json")\nmodule.exports = { nsis: { customNsisBinary: bin }, portable: { customNsisResources: { url: "${url}", checksum: "${checksum}", version: "1" } } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings.map(w => w.split("\n")[0])).toEqual([
      "`nsis.customNsisBinary` was replaced by `toolsets.nsis` and `nsis.installerDebugLogging` in electron-builder v27.",
      "`portable.customNsisResources` was replaced by `toolsets.nsis` in electron-builder v27.",
    ])
  })

  test("portable debugLogging is dropped with a warning; null keys are removed; a spread is not mistaken for the key", () => {
    const result = run(
      `const shared = {}\nmodule.exports = {\n  portable: {\n    ...shared,\n    customNsisBinary: { debugLogging: true },\n  },\n  nsisWeb: {\n    ...shared,\n    customNsisResources: null,\n  },\n}\n`
    )
    expect(result.code).toBe(`const shared = {}\nmodule.exports = {\n  portable: {\n    ...shared,\n  },\n  nsisWeb: {\n    ...shared,\n  },\n}\n`)
    // the spread may add a customNsisBinary or customNsisResources of its own
    expect(result.warnings).toEqual([
      PORTABLE_DEBUG_LOGGING_DROPPED,
      expect.stringMatching(/^nsisWeb has a spread or computed key, so migrate-schema cannot read the options it adds; /),
      expect.stringMatching(/^portable has a spread or computed key, so migrate-schema cannot read the options it adds; /),
    ])
  })
})

describe("migrateProgrammaticSource — files / extraResources / extraFiles → fileOptions", () => {
  test("moves the flat keys under fileOptions, preserving comments and the values' source text", () => {
    const src = `// config
export default {
  appId: "com.example.app",
  // app sources
  files: [
    "dist/**", // compiled output
    "package.json",
  ],
  mac: {
    extraResources: [{ from: "assets/mac", to: "." }],
  },
}
`
    const result = run(src)
    expect(result.status).toBe("migrated")
    expect(result.code).toContain("// config")
    expect(result.code).toContain('"dist/**", // compiled output')
    expect(objFromCjs(result.code)).toEqual({
      appId: "com.example.app",
      fileOptions: { files: ["dist/**", "package.json"] },
      mac: { fileOptions: { extraResources: [{ from: "assets/mac", to: "." }] } },
    })
    expect(result.changes.map(c => c.description)).toEqual(["moved files → fileOptions.files", "moved mac.extraResources → mac.fileOptions.extraResources"])
  })

  test("a flat key also set under fileOptions is removed with the same warning as migrateConfig", () => {
    const src = `module.exports = { files: ["flat"], fileOptions: { files: ["nested"] } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(objFromCjs(result.code)).toEqual({ fileOptions: { files: ["nested"] } })
    expect(result.warnings).toEqual(migrateConfig(objFromCjs(src)).warnings)
  })

  test("a flat key in a platform section a spread may set fileOptions in is not moved", () => {
    const src = `const base = {}\nmodule.exports = { win: { ...base, files: ["dist/**"] } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([
      `win.fileOptions may be set by a spread or computed key; move win.files into it manually. See ${CONFIG_CHANGES_URL}#file-options-fileoptions`,
      // the spread may set v26 signing options of win too
      `win has a spread or computed key, so migrate-schema cannot read the options it adds; if they set v26 options, move them by hand (signtoolOptions / azureSignOptions into win.sign). See ${CONFIG_CHANGES_URL}#windows-signing-winsign`,
    ])
  })

  test("a fileOptions that is not an object literal is not rewritten", () => {
    const src = `const shared = { files: ["dist/**"] }\nmodule.exports = { fileOptions: shared, extraFiles: ["e"] }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([`fileOptions is not an object literal; move extraFiles into it manually. See ${CONFIG_CHANGES_URL}#file-options-fileoptions`])
  })
})

describe("migrateProgrammaticSource — the TypeScript compiler API", () => {
  const typescript = loadTypeScript(process.cwd())
  // the main export of the `typescript` package of TypeScript 7
  const typeScript7 = { version: "7.0.2", versionMajorMinor: "7.0" }
  const notInstalled = () => {
    throw new Error("Cannot find module")
  }

  test("a module without the compiler API is not used", () => {
    expect(findTypeScriptCompilerApi(() => typeScript7)).toBeNull()
    expect(findTypeScriptCompilerApi(notInstalled)).toBeNull()
    expect(findTypeScriptCompilerApi(id => (id === "typescript" ? typescript : notInstalled()))).toBe(typescript)
  })

  test("@typescript/typescript6 is used next to the typescript package of TypeScript 7", () => {
    expect(findTypeScriptCompilerApi(id => (id === "typescript" ? typeScript7 : id === "@typescript/typescript6" ? typescript : notInstalled()))).toBe(typescript)
    expect(findTypeScriptCompilerApi(id => (id === "@typescript/typescript6" ? typescript : notInstalled()))).toBe(typescript)
  })

  /** A project directory whose node_modules holds `packages` (name → the source of its index.js). */
  async function projectWith(tmpDir: TmpDir, packages: Record<string, string>): Promise<string> {
    const projectDir = await tmpDir.getTempDir({ prefix: "migrate-schema-typescript" })
    for (const [name, main] of Object.entries(packages)) {
      await fs.mkdir(path.join(projectDir, "node_modules", name), { recursive: true })
      await fs.writeFile(path.join(projectDir, "node_modules", name, "index.js"), main)
    }
    return projectDir
  }
  const compilerApi = (name: string) => `module.exports = { name: "${name}", createSourceFile() {}, ScriptKind: {}, SyntaxKind: {}, ScriptTarget: {} }\n`
  const mainOfTypeScript7 = `module.exports = ${JSON.stringify(typeScript7)}\n`

  // an electron-builder run with npx, or installed globally, has no TypeScript next to it
  test("is looked up from the project, then where electron-builder is installed", async ({ tmpDir }) => {
    expect(loadTypeScript(await projectWith(tmpDir, { typescript: compilerApi("typescript") })).name).toBe("typescript")
    const nextToTypeScript7 = await projectWith(tmpDir, { typescript: mainOfTypeScript7, "@typescript/typescript6": compilerApi("@typescript/typescript6") })
    expect(loadTypeScript(nextToTypeScript7).name).toBe("@typescript/typescript6")
    expect(loadTypeScript(await projectWith(tmpDir, { typescript: mainOfTypeScript7 }))).toBe(typescript)
  })
})

// A shorthand or method renamed by a move keeps its value: a shorthand becomes `newKey: variable`, a method or accessor keeps its body.
describe("migrateProgrammaticSource — renamed shorthand, method and accessor members", () => {
  test.each<[string, string, string]>([
    ["nativeRebuilder", `const nativeRebuilder = "parallel"\nmodule.exports = {\n  appId: "a",\n  nativeRebuilder,\n}\n`, "rebuildMode: nativeRebuilder"],
    ["mac.signIgnore", `const signIgnore = ["x"]\nmodule.exports = {\n  mac: {\n    signIgnore,\n  },\n}\n`, "ignore: signIgnore"],
    ["mac.asarUnpack", `const asarUnpack = ["*.node"]\nmodule.exports = {\n  mac: {\n    asarUnpack,\n  },\n}\n`, "unpack: asarUnpack"],
    ["mac.asarUnpack next to asar: true", `const asarUnpack = ["*.node"]\nmodule.exports = {\n  mac: {\n    asar: true,\n    asarUnpack,\n  },\n}\n`, "unpack: asarUnpack"],
    ["mac.asarUnpack next to asar: {}", `const asarUnpack = ["*.node"]\nmodule.exports = {\n  mac: {\n    asar: {},\n    asarUnpack,\n  },\n}\n`, "unpack: asarUnpack"],
    ["a mac.asarUnpack getter", `module.exports = {\n  mac: {\n    get asarUnpack() {\n      return ["*.node"]\n    },\n  },\n}\n`, "get unpack() {"],
  ])("%s", (_name, src, expected) => {
    const result = expectMigratesLikeMigrateConfig(src)
    expect(result.code).toContain(expected)
  })
})

// The flat value wins over the one the target object already has, as in migrateConfig; a target that cannot be read is left alone.
describe("migrateProgrammaticSource — moves into an object that cannot be read", () => {
  test.each<[string, string, string]>([
    ["a conditional asar", `module.exports = { asar: process.env.NO_ASAR ? false : true, asarUnpack: ["**/*.node"] }\n`, "#asar-options-asar"],
    ["a shorthand asar", `const asar = {}\nmodule.exports = { asar, asarUnpack: ["**/*.node"] }\n`, "#asar-options-asar"],
    ["an asar with a spread", `const base = {}\nmodule.exports = { asar: { ...base }, disableAsarIntegrity: true }\n`, "#asar-options-asar"],
    [
      "an asarUnpack to merge that is not a literal",
      `const extraUnpack = ["**/*.dll"]\nmodule.exports = { "asar-unpack": "**/*.node", asarUnpack: extraUnpack }\n`,
      "#asar-options-asar",
    ],
    ["an asar.unpack to merge into that is not a literal", `const unpack = ["a"]\nmodule.exports = { asar: { unpack }, asarUnpack: ["b"] }\n`, "#asar-options-asar"],
    ["a shorthand nativeModules", `const nativeModules = {}\nmodule.exports = { nativeModules, npmSkipBuildFromSource: true }\n`, "#native-module-options-nativemodules"],
    ["a shorthand mac.sign", `const sign = require("./sign")\nmodule.exports = { mac: { sign, identity: "Developer ID Application: X" } }\n`, "#macos-signing-macsign"],
    ["a mac.sign from require()", `module.exports = { mac: { sign: require("./sign.js"), identity: "Developer ID Application: X" } }\n`, "#macos-signing-macsign"],
    ["a mac.sign from a call", `const makeSign = () => ({})\nmodule.exports = { mac: { sign: makeSign(), identity: "Developer ID Application: X" } }\n`, "#macos-signing-macsign"],
    ["a mac a spread may set sign in", `const base = { sign: "./sign.js" }\nmodule.exports = { mac: { ...base, hardenedRuntime: true } }\n`, "#macos-signing-macsign"],
    ["a mac.universal with a spread", `const base = {}\nmodule.exports = { mac: { universal: { ...base }, mergeASARs: true } }\n`, "#macuniversal"],
    ["a win a spread may set sign in", `const base = {}\nmodule.exports = { win: { ...base, signtoolOptions: { certificateFile: "c.pfx" } } }\n`, "#windows-signing-winsign"],
  ])("%s is left in place with a warning", (_name, src, anchor) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.changes).toEqual([])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain(`${CONFIG_CHANGES_URL}${anchor}`)
  })

  test("the warning for a nativeModules that cannot be read says that npmSkipBuildFromSource is inverted", () => {
    const result = run(`const nativeModules = {}\nmodule.exports = { nativeModules, npmSkipBuildFromSource: true }\n`, "electron-builder.cjs")
    expect(result.warnings[0]).toContain("[npmSkipBuildFromSource]")
    expect(result.warnings[0]).toContain("npmSkipBuildFromSource becomes buildDependenciesFromSource with the value inverted")
  })

  test("a shorthand mac next to helper-bundle-id is reported and left in place", () => {
    const src = `const mac = {}\nmodule.exports = { "helper-bundle-id": "com.x.helper", mac }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src)
    expect(result.warnings.map(w => w.split(" ")[0])).toEqual(["mac", "mac"])
    expect(result.warnings[1]).toContain("so helper-bundle-id was left in place")
  })

  // a string path, a template, a function or a method is a custom signer, which cannot hold options
  test.each(["sign: `./sign-${process.platform}.js`", "async sign(configuration) {}"])("mac.sign as %s is a custom signer", sign => {
    const src = `module.exports = { mac: { ${sign}, identity: "Developer ID Application: X" } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src)
    expect(result.changes).toEqual([])
    expect(result.warnings).toEqual([expect.stringContaining("mac.sign is a custom signing function/path")])
  })

  test("a mac.sign: undefined takes the moved fields, as no custom signer", () => {
    const result = run(`module.exports = { mac: { sign: undefined, identity: "Developer ID Application: X" } }\n`, "electron-builder.cjs")
    expect(objFromCjs(result.code)).toEqual({ mac: { sign: { identity: "Developer ID Application: X" } } })
  })
})

// mas inherits mac.sign, and masDev mas.sign, then mac.sign, when it sets none: a sign object of its own replaces an inherited custom signer
describe("migrateProgrammaticSource — mas / masDev signing options next to a custom signer they inherit", () => {
  const customSigner = { sign: "./sign.js" }
  test.each<[string, Record<string, any>]>([
    [
      "options kept with the warning",
      { mac: customSigner, mas: { identity: "Apple Distribution: Acme (TEAM)", provisioningProfile: "build/mas.provisionprofile" }, masDev: { signIgnore: ["x"] } },
    ],
    [
      "a masDev next to the custom signer of mas",
      { mac: { sign: { identity: "Developer ID Application: Acme (TEAM)" } }, mas: { sign: "./mas-sign.js" }, masDev: { identity: "Apple Development: Acme (TEAM)" } },
    ],
    ["a sign object of its own", { mac: customSigner, mas: { sign: { hardenedRuntime: false }, identity: "X" } }],
    ["a sign: null of its own", { mac: customSigner, mas: { sign: null, identity: "X" } }],
    ["an inherited sign object", { mac: { sign: { identity: "M" } }, mas: { identity: "X" } }],
    ["identity: null alone", { mac: customSigner, mas: { identity: null } }],
    ["a null that means unset alone", { mac: customSigner, mas: { provisioningProfile: null } }],
    ["a null that means unset next to an option", { mac: customSigner, mas: { entitlements: "build/mas.plist", provisioningProfile: null } }],
    ["identity: null next to a null option", { mac: customSigner, mas: { identity: null, hardenedRuntime: null } }],
    ["identity: null next to an option", { mac: customSigner, mas: { identity: null, entitlements: "e.plist" } }],
    ["identity: null next to an option and a null that means unset", { mac: customSigner, mas: { identity: null, entitlements: "e.plist", provisioningProfile: null } }],
    [
      "a masDev identity: null next to the custom signer of mas",
      { mas: { sign: "./mas-sign.js" }, masDev: { identity: null, entitlements: "e.plist", provisioningProfile: null } },
    ],
    ["a mas identity: null through which masDev, with an identity, inherits the custom signer", { mac: customSigner, mas: { identity: null }, masDev: { identity: "Dev ID" } }],
    [
      "a mas identity: null with options through which masDev, with an identity, inherits the custom signer",
      { mac: customSigner, mas: { identity: null, entitlements: "e.plist", type: null }, masDev: { identity: "Dev ID" } },
    ],
    ["a mas identity: null next to a masDev with a sign: null of its own", { mac: customSigner, mas: { identity: null }, masDev: { sign: null, identity: "Dev ID" } }],
    ["a mas identity: null next to a masDev identity: null", { mac: customSigner, mas: { identity: null }, masDev: { identity: null } }],
    ["a mas identity: null whose sign object masDev inherits", { mac: customSigner, mas: { identity: null }, masDev: { entitlements: "dev.plist", hardenedRuntime: null } }],
    ["another null field", { mac: customSigner, mas: { entitlements: null } }],
    ["a masDev next to a mas.sign: null", { mac: customSigner, mas: { sign: null }, masDev: { provisioningProfile: "build/dev.provisionprofile" } }],
    ["a bare mas.sign: null", { mac: customSigner, mas: { sign: null } }],
    ["a bare masDev.sign: null next to the custom signer of mas", { mas: { sign: "./mas-sign.js" }, masDev: { sign: null } }],
    ["a bare masDev.sign: null next to the custom signer of mac, through a mas without a sign", { mac: customSigner, mas: { target: "mas" }, masDev: { sign: null } }],
    ["a mas.sign: null next to a null that means unset", { mac: customSigner, mas: { sign: null, type: null } }],
    ["a bare mas.sign: null next to an inherited sign object", { mac: { sign: { identity: "X" } }, mas: { sign: null } }],
    ["a mas.sign: null next to a null that means unset, without a custom signer", { mas: { sign: null, type: null } }],
    ["a bare sign: null in mas and masDev", { mac: customSigner, mas: { sign: null }, masDev: { sign: null } }],
    ["a custom signer next to signing options of its own", { mac: { sign: "./sign.js", identity: "M" }, mas: { identity: "X" }, masDev: { sign: null } }],
    ["identity: null with nulls and options", { mac: customSigner, mas: { identity: null, hardenedRuntime: null, entitlements: "e.plist", provisioningProfile: null } }],
    [
      "a mas.sign: null with a null that means unset, and masDev options",
      { mac: customSigner, mas: { sign: null, type: null }, masDev: { identity: null, entitlements: "dev.plist", hardenedRuntime: null } },
    ],
  ])("%s migrates as migrateConfig migrates it", (_name, config) => {
    const result = run(`module.exports = ${JSON.stringify(config)}\n`, "electron-builder.cjs")
    const expected = migrateConfig(config)
    expect(evalCjs(result.code)).toEqual(expected.migrated)
    expect(result.changes).toEqual(expected.changes)
    expect(result.warnings).toEqual(expected.warnings)
  })

  // deepAssign skips undefined, so a section with sign: undefined inherits the custom signer as one without a sign does
  test("a mas.sign: undefined sets no sign", () => {
    const src = `module.exports = { mac: { sign: "./sign.js" }, mas: { sign: undefined, identity: "X" } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual(migrateConfig(evalCjs(src)).warnings)
    expect(result.warnings).toEqual([expect.stringMatching(/^mac\.sign is a custom signer and mas sets \[identity\]: /)])
  })

  // deepAssign skips undefined, so masDev takes the identity: null of mas and is not signed, and the mas.sign object replaces no signer that runs
  test("a masDev identity: undefined sets no identity", () => {
    const src = `module.exports = { mac: { sign: "./sign.js" }, mas: { identity: null }, masDev: { identity: undefined, entitlements: "dev.plist" } }\n`
    const result = run(src, "electron-builder.cjs")
    const expected = migrateConfig(evalCjs(src))
    expect(evalCjs(result.code)).toEqual(expected.migrated)
    expect(evalCjs(result.code).mas).toEqual({ sign: { identity: null } })
    expect(result.warnings).toEqual(expected.warnings)
  })

  // a JS config usually passes a function or an imported module
  test.each([
    "sign: `./sign-${process.platform}.js`",
    "sign: async configuration => {}",
    "sign: function (configuration) {}",
    "async sign(configuration) {}",
    "sign: customSign",
    "sign",
    "sign: makeSign()",
    'sign: require("./sign")',
    'sign: process.env.CI ? "./sign.js" : undefined',
  ])("a mac.sign written as %s is a custom signer that mas and masDev inherit", sign => {
    const src = `const customSign = async () => {}\nconst sign = customSign\nconst makeSign = () => customSign\nmodule.exports = { mac: { ${sign} }, mas: { identity: "X" }, masDev: { sign: null } }\n`
    const result = run(src, "electron-builder.cjs")
    const expected = migrateConfig({ mac: customSigner, mas: { identity: "X" }, masDev: { sign: null } })
    expect(result.warnings).toEqual(expected.warnings)
    expect(result.changes).toEqual(expected.changes)
    expect(result.code).toBe(src.replace("masDev: { sign: null }", "masDev: { sign: {} }"))
  })

  // the options of mac stay next to a sign the codemod cannot read, and mas and masDev inherit that sign as a custom signer
  test("a shorthand mac.sign next to signing options of its own is a custom signer that mas and masDev inherit", () => {
    const src = `const sign = async () => {}\nmodule.exports = { mac: { sign, identity: "M" }, mas: { identity: "X" }, masDev: { sign: null } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src.replace("masDev: { sign: null }", "masDev: { sign: {} }"))
    expect(result.warnings).toEqual([
      expect.stringMatching(/^mac\.sign is not an object literal/),
      expect.stringMatching(/^mac\.sign is a custom signer and mas sets \[identity\]: /),
    ])
  })

  // a sign: null before a spread is read as null, so mas and masDev inherit no custom signer from it
  test("a mac.sign: null before a spread passes no custom signer to mas", () => {
    const src = `const extra = {}\nmodule.exports = { mac: { sign: null, identity: "M", ...extra }, mas: { identity: "X" } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(evalCjs(result.code).mas).toEqual(migrateConfig(evalCjs(src)).migrated.mas)
    expect(result.warnings).toEqual([expect.stringMatching(/^mac\.sign is not an object literal/)])
  })
})

describe("migrateProgrammaticSource — electronDownload and win.azureSignOptions members", () => {
  test.each<[string, string]>([
    ["a shorthand mirror", `const mirror = "https://m/"\nmodule.exports = { electronDownload: { mirror, isVerifyChecksum: false } }\n`],
    ["a shorthand mirror of a hand-renamed electronGet", `const mirror = "https://m/"\nmodule.exports = { electronGet: { mirror } }\n`],
    [
      "shorthand Azure options",
      `const endpoint = "https://e/"\nconst publisherName = "CN=A"\nmodule.exports = { win: { sign: null, azureSignOptions: { endpoint, certificateProfileName: "p", codeSigningAccountName: "a", publisherName } } }\n`,
    ],
    ["an Azure extra key from a template", 'module.exports = { win: { azureSignOptions: { endpoint: "https://e/", D: `a-${process.env.X}` } } }\n'],
  ])("%s is moved", (_name, src) => {
    expectMigratesLikeMigrateConfig(src)
  })

  test.each<[string, string, string]>([
    ["electronDownload with a spread", `const shared = {}\nmodule.exports = { electronDownload: { ...shared, mirror: "https://m/" } }\n`, "#electrondownload-electronget"],
    ["electronDownload with a method", `module.exports = { electronDownload: { get mirror() { return "https://m/" } } }\n`, "#electrondownload-electronget"],
    [
      "a mirrorOptions that is not an object literal",
      `const mo = {}\nmodule.exports = { electronDownload: { mirrorOptions: mo, isVerifyChecksum: false } }\n`,
      "#electrondownload-electronget",
    ],
    [
      "a hand-renamed electronGet with a mirrorOptions that is not an object literal",
      `const o = {}\nmodule.exports = { electronGet: { mirror: "https://m", mirrorOptions: o } }\n`,
      "#electrondownload-electronget",
    ],
    [
      "an electronDownload that is not an object literal",
      `const dl = { mirror: "https://m/", isVerifyChecksum: false }\nmodule.exports = { electronDownload: dl }\n`,
      "#electrondownload-electronget",
    ],
    ["a shorthand electronDownload", `const electronDownload = { mirror: "https://m/" }\nmodule.exports = { electronDownload }\n`, "#electrondownload-electronget"],
    ["an electronGet that is not an object literal", `const options = { mirror: "https://m/" }\nmodule.exports = { electronGet: options }\n`, "#electrondownload-electronget"],
    ["win.azureSignOptions with a spread", `const a = {}\nmodule.exports = { win: { azureSignOptions: { ...a, publisherName: "CN=A" } } }\n`, "#windows-signing-winsign"],
    [
      "an additionalMetadata that is not an object literal",
      `const meta = { A: "a" }\nmodule.exports = { win: { azureSignOptions: { endpoint: "https://e/", additionalMetadata: meta } } }\n`,
      "#windows-signing-winsign",
    ],
    // additionalMetadata takes strings, which a value the AST cannot read may not be
    [
      "an Azure extra key that is not a literal",
      `module.exports = { win: { azureSignOptions: { endpoint: "https://e/", CorrelationId: process.env.CID } } }\n`,
      "#windows-signing-winsign",
    ],
    [
      "an Azure option next to win.sign: null that cannot be moved",
      `const a = {}\nmodule.exports = { win: { sign: null, azureSignOptions: { ...a } } }\n`,
      "#windows-signing-winsign",
    ],
  ])("%s is left in place with a warning", (_name, src, anchor) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain(`${CONFIG_CHANGES_URL}${anchor}`)
    expect(result.warnings[0]).not.toContain("process.env")
  })

  test.each<[string, Record<string, any>]>([
    ["one option", { electronDownload: { mirror: "https://m/", cache: "/c" } }],
    ["several options", { electronDownload: { customDir: "d", customFilename: "f", force: true } }],
    ["a hand-renamed electronGet", { electronGet: { mirror: "https://m/", strictSSL: false } }],
  ])("the electronDownload options electronGet has no key for are named as migrateConfig names them: %s", (_name, config) => {
    const result = run(`module.exports = ${JSON.stringify(config)}\n`, "electron-builder.cjs")
    expect(result.warnings).toEqual(migrateConfig(config).warnings)
    expect(result.warnings).toHaveLength(1)
  })

  test("an electronDownload that cannot be reshaped names what replaces the options electronGet has no key for, as migrateConfig does", () => {
    const result = run(`const shared = {}\nmodule.exports = { electronDownload: { ...shared, cache: "/c", force: true } }\n`, "electron-builder.cjs")
    const dropped = migrateConfig({ electronDownload: { cache: "/c", force: true } }).warnings[0]
    expect(result.warnings).toEqual([
      "electronDownload has a spread, method, accessor or computed key, or a mirrorOptions that is not an object literal, which migrate-schema cannot reshape, so it was left in place; " +
        "rewrite it by hand as electronGet (mirror → mirrorOptions.mirror, isVerifyChecksum: false → unsafelyDisableChecksums: true), " +
        `without cache, customDir, customFilename, strictSSL, platform, arch, version, force: electronGet has no key for them. ${dropped.substring(dropped.indexOf("For customDir / customFilename"))}`,
    ])
    expect(result.warnings[0]).not.toContain("ELECTRON_BUILDER_CACHE")
  })

  test("a win.azureSignOptions extra key that is not a literal is named, without its value", () => {
    const result = run(`module.exports = { win: { azureSignOptions: { endpoint: "https://e/", CorrelationId: process.env.CID } } }\n`, "electron-builder.cjs")
    expect(result.warnings[0]).toContain("win.azureSignOptions sets CorrelationId to a value that is not a literal")
  })

  test("win.signtoolOptions or win.azureSignOptions that is not an object literal is left in place with a warning", () => {
    for (const [key, type] of [
      ["signtoolOptions", "signtool"],
      ["azureSignOptions", "azure"],
    ]) {
      const src = `const options = {}\nmodule.exports = { win: { ${key}: options } }\n`
      const result = run(src, "electron-builder.cjs")
      expect(result.code).toBe(src)
      expect(result.warnings).toEqual([
        `win.${key} is not an object literal, so migrate-schema cannot read it; it was left in place. Move it to win.sign: { type: "${type}", … } by hand. See ${CONFIG_CHANGES_URL}#windows-signing-winsign`,
      ])
    }
  })

  // Azure took priority in v26
  test("win.signtoolOptions is not migrated when win.azureSignOptions cannot be read", () => {
    const src = `const azure = {}\nmodule.exports = { win: { azureSignOptions: azure, signtoolOptions: { certificateFile: "c.pfx" } } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([expect.stringContaining("win.azureSignOptions is not an object literal")])
  })
})

describe("migrateProgrammaticSource — a snap the codemod cannot read", () => {
  test.each<[string, string]>([
    ["a variable", `const snapOptions = { confinement: "classic", grade: "stable" }\nmodule.exports = { appId: "a", snap: snapOptions }\n`],
    ["require()", `module.exports = { appId: "a", snap: require("./snap.json") }\n`],
    ["a shorthand", `const snap = { confinement: "classic" }\nmodule.exports = { appId: "a", snap }\n`],
    ["an object with a spread", `const base = { base: "core22" }\nmodule.exports = { appId: "a", snap: { ...base, confinement: "classic" } }\n`],
    ["a base that is not a string literal", `const SNAP_BASE = "core22"\nmodule.exports = { snap: { base: SNAP_BASE, confinement: "classic" } }\n`],
  ])("snap from %s is left in place with a warning", (_name, src) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([expect.stringContaining(`See ${CONFIG_CHANGES_URL}#snap-snapcraft`)])
  })

  test("snap next to a snapcraft that is not an object literal is left in place, and the snapcraft is reported too", () => {
    const src = `const snapcraft = { base: "core22" }\nmodule.exports = { snap: { confinement: "classic" }, snapcraft }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([
      expect.stringMatching(/^snapcraft is not an object literal, so migrate-schema cannot read it; .*#githuboptions-gitlaboptions-vprefixedtagname$/),
      expect.stringContaining(`See ${CONFIG_CHANGES_URL}#snap-snapcraft`),
    ])
  })

  test("a snap next to a snapcraft is removed with a warning that names its keys, never merged", () => {
    const result = run(`module.exports = { snap: { base: "core20", summary: "x" }, snapcraft: { base: "core22", core22: { grade: "stable" } } }\n`, "electron-builder.cjs")
    expect(objFromCjs(result.code)).toEqual({ snapcraft: { base: "core22", core22: { grade: "stable" } } })
    expect(result.warnings).toEqual([expect.stringContaining("snap was removed without merging [base, summary] into snapcraft")])
  })
})

describe("migrateProgrammaticSource — values that are not literals", () => {
  test.each(['signExecutable: process.env.SIGN === "1"', "signAndEditExecutable"])("win.%s is left in place with a warning", flag => {
    const src = `const signAndEditExecutable = false\nmodule.exports = { win: { ${flag} } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([expect.stringContaining(`${CONFIG_CHANGES_URL}#winsignexecutable-winsignandeditexecutable-removed`)])
  })

  test("a win.signExecutable that is not a literal stays while signtoolOptions moves into win.sign", () => {
    const result = run(`module.exports = { win: { signExecutable: process.env.SIGN === "1", signtoolOptions: { certificateFile: "c.pfx" } } }\n`, "electron-builder.cjs")
    expect(result.code).toContain('signExecutable: process.env.SIGN === "1"')
    expect(result.code).toContain('type: "signtool"')
    expect(result.code).not.toContain("signtoolOptions")
  })

  test.each<[string, string, string]>([
    [
      "an expression",
      `module.exports = { publish: { provider: "github", vPrefixedTagName: process.env.V_PREFIX !== "0" } }\n`,
      `tagNamePrefix: (process.env.V_PREFIX !== "0") === false ? "" : "v"`,
    ],
    [
      "a shorthand",
      `const vPrefixedTagName = false\nmodule.exports = { publish: { provider: "github", vPrefixedTagName } }\n`,
      `tagNamePrefix: (vPrefixedTagName) === false ? "" : "v"`,
    ],
    [
      "an expression next to an empty tagNamePrefix",
      `const flag = false\nmodule.exports = { publish: { provider: "github", tagNamePrefix: "", vPrefixedTagName: flag } }\n`,
      `tagNamePrefix: (flag) === false ? "" : "v"`,
    ],
    [
      "false next to a tagNamePrefix that is not a literal",
      `const prefix = ""\nmodule.exports = { publish: { provider: "github", tagNamePrefix: prefix, vPrefixedTagName: false } }\n`,
      `tagNamePrefix: (prefix) || ""`,
    ],
  ])("a GitHub vPrefixedTagName from %s keeps the v26 tag prefix", (_name, src, expected) => {
    const result = expectMigratesLikeMigrateConfig(src)
    expect(result.code).toContain(expected)
    expect(result.code).not.toContain("vPrefixedTagName:")
  })

  test("a null tagNamePrefix next to vPrefixedTagName takes its choice, as v26 did", () => {
    const result = expectMigratesLikeMigrateConfig(`module.exports = { publish: { provider: "github", tagNamePrefix: null, vPrefixedTagName: false } }\n`)
    expect(result.code).toContain('tagNamePrefix: ""')
  })

  test("linux.syncDesktopName that is not literally true is removed with the warning of false", () => {
    const result = run(`module.exports = { linux: { syncDesktopName: process.env.SYNC === "1" } }\n`, "electron-builder.cjs")
    expect(result.code).not.toContain("syncDesktopName")
    expect(result.warnings).toEqual([expect.stringContaining("linux.syncDesktopName: false disabled desktop-name syncing in v26")])
  })

  test.each<[string, string]>([
    ["npmSkipBuildFromSource", `const npmSkipBuildFromSource = true\nmodule.exports = { npmSkipBuildFromSource }\n`],
    ["squirrelWindows.noMsi", `const noMsi = true\nmodule.exports = { squirrelWindows: { noMsi } }\n`],
    ["asarUnpack", `const asarUnpack = ["*.node"]\nmodule.exports = { asarUnpack }\n`],
    ["disableSanityCheckAsar", `const disableSanityCheckAsar = true\nmodule.exports = { asar: { smartUnpack: false }, disableSanityCheckAsar }\n`],
  ])("a shorthand %s is migrated as its variable", (_name, src) => {
    expectMigratesLikeMigrateConfig(src)
  })
})

// The build rejects the v26 options a section holds; a section the codemod cannot read gets a warning, so migrate-schema does not call the config "already up to date".
describe("migrateProgrammaticSource — sections the codemod cannot read", () => {
  test.each<[string, string, string]>([
    ["a shorthand mac", `const mac = { identity: "X", hardenedRuntime: true }\nmodule.exports = { appId: "a", mac }\n`, "mac is not an object literal"],
    ["a conditional mac", `module.exports = { mac: process.env.CI ? { identity: "X" } : { identity: null } }\n`, "mac is not an object literal"],
    ["a toolsets from a call", `const toolsets = () => ({})\nmodule.exports = { toolsets: toolsets() }\n`, "toolsets is not an object literal"],
    [
      "a publish that is not a literal",
      `const publish = { provider: "github", vPrefixedTagName: false }\nmodule.exports = { publish }\n`,
      "publish is not an object or array literal",
    ],
    [
      "a publish entry that is not a literal",
      `const github = { provider: "github" }\nmodule.exports = { win: { publish: ["s3", github] } }\n`,
      "win.publish is not an object or array literal",
    ],
  ])("%s is reported", (_name, src, warning) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.warnings).toEqual([expect.stringContaining(warning)])
    expect(result.warnings[0]).toContain(CONFIG_CHANGES_URL)
  })

  test.each<[string, string, string]>([
    ["get asarUnpack()", `module.exports = { get asarUnpack() { return ["a"] } }\n`, "#asar-options-asar"],
    ["mac()", `module.exports = { mac() { return {} } }\n`, "#macos-signing-macsign"],
    ["get publish()", `module.exports = { get publish() { return null } }\n`, "#githuboptions-gitlaboptions-vprefixedtagname"],
    ["get snap()", `module.exports = { get snap() { return {} } }\n`, "#snap-snapcraft"],
    ["win.azureSignOptions get X()", `module.exports = { win: { azureSignOptions: { endpoint: "e", get X() { return "x" } } } }\n`, "#windows-signing-winsign"],
    ["get electronDownload()", `module.exports = { get electronDownload() { return {} } }\n`, "#electrondownload-electronget"],
    ["get electronGet()", `module.exports = { get electronGet() { return {} } }\n`, "#electrondownload-electronget"],
    ["win get signExecutable()", `module.exports = { win: { get signExecutable() { return false } } }\n`, "#winsignexecutable-winsignandeditexecutable-removed"],
  ])("a member written as a method or accessor is left in place with a warning: %s", (_name, src, anchor) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain(`${CONFIG_CHANGES_URL}${anchor}`)
  })

  test("an asar option written as a method is named as one", () => {
    const result = run(`module.exports = { disableAsarIntegrity() { return true } }\n`, "electron-builder.cjs")
    expect(result.warnings).toEqual([
      `[disableAsarIntegrity] were left in place: migrate-schema does not move a method or accessor into asar; move them into asar by hand. See ${CONFIG_CHANGES_URL}#asar-options-asar`,
    ])
  })

  test("options assigned to the config after its declaration are reported", () => {
    const result = run(
      `const config = { appId: "a" }\nconfig.mac = { identity: "X" }\nconfig.win.sign = null\nObject.assign(config, { npmRebuild: false })\nmodule.exports = config\n`,
      "electron-builder.cjs"
    )
    expect(result.warnings.map(w => w.split(" after the declaration")[0])).toEqual([
      "config.mac is assigned",
      "config.win.sign is assigned",
      "Object.assign(config, …) adds options to config",
    ])
  })

  // after the rewrite, config.files is undefined and config.files.push(…) throws when the script runs
  test("a later use of an option the codemod moved or removed is reported", () => {
    const src =
      `const config = { appId: "a", files: ["dist/**"], npmRebuild: false, mac: { identity: "X" } }\n` +
      `if (process.env.EXTRA) config.files.push("extra/**")\ndelete config["npmRebuild"]\nconsole.log(config.mac.identity, config.appId, config.mac.target, config[key].files)\n` +
      `if (config.files === undefined) {}\nbuild({ config })\n`
    const result = run(`const { build } = require("electron-builder")\n${src}`, "build.cjs")
    expect(result.status).toBe("migrated")
    expect(result.warnings.map(w => w.split(", which migrate-schema moved or removed")[0])).toEqual([
      "config.files.push uses files",
      'config["npmRebuild"] uses npmRebuild',
      "config.mac.identity uses mac.identity",
      "config.files uses files",
    ])
  })

  test("a later use of module.exports is reported, and an option the codemod left in place is not", () => {
    const result = run(`module.exports = { files: ["dist/**"], appId: "a" }\nmodule.exports.files.push("x")\nconsole.log(module.exports.appId)\n`, "electron-builder.cjs")
    expect(result.warnings).toEqual([`module.exports.files.push uses files, which migrate-schema moved or removed; update it by hand. See ${CONFIG_CHANGES_URL}`])
  })

  test.each<[string, string, string[]]>([
    [
      "module.exports",
      `module.exports = { appId: "a" }\nmodule.exports.mac = { identity: "X" }\nmodule.exports["win"] = { signExecutable: false }\nObject.assign(module.exports, { npmRebuild: false })\n`,
      ["module.exports.mac is assigned", 'module.exports["win"] is assigned', "Object.assign(module.exports, …) adds options to module.exports"],
    ],
    ["exports.default", `exports.default = { appId: "a" }\nexports.default.mac.identity = "X"\n`, ["exports.default.mac.identity is assigned"]],
  ])("options assigned to the %s a config is exported through are reported", (_name, src, expected) => {
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.warnings.map(w => w.split(" after the declaration")[0])).toEqual(expected)
  })

  // the build rejects the GitHub vPrefixedTagName of their publish
  test.each(["apk", "appx", "deb", "dmg", "flatpak", "freebsd", "msi", "msiWrapped", "msix", "p5p", "pacman", "pkg", "rpm", "snapcraft"])(
    "a %s that is not an object literal is reported",
    key => {
      const result = run(`const options = { publish: { provider: "github", vPrefixedTagName: false } }\nmodule.exports = { ${key}: options }\n`, "electron-builder.cjs")
      expect(result.status).toBe("no-op")
      expect(result.warnings).toEqual([
        `${key} is not an object literal, so migrate-schema cannot read it; if it sets v26 options, move them by hand (a GitHub vPrefixedTagName in its publish becomes tagNamePrefix). ` +
          `See ${CONFIG_CHANGES_URL}#githuboptions-gitlaboptions-vprefixedtagname`,
      ])
    }
  )

  test.each(["core18", "core20", "core22", "core24"])("a snapcraft.%s that is not an object literal, or that has a spread, is reported", base => {
    const prelude = `const options = { publish: { provider: "github", vPrefixedTagName: false } }\n`
    const unread = run(`${prelude}module.exports = { snapcraft: { base: "${base}", ${base}: options } }\n`, "electron-builder.cjs")
    expect(unread.status).toBe("no-op")
    expect(unread.warnings).toEqual([
      `snapcraft.${base} is not an object literal, so migrate-schema cannot read it; if it sets v26 options, move them by hand (a GitHub vPrefixedTagName in its publish becomes tagNamePrefix). ` +
        `See ${CONFIG_CHANGES_URL}#githuboptions-gitlaboptions-vprefixedtagname`,
    ])
    const spread = run(`${prelude}module.exports = { snapcraft: { base: "${base}", ${base}: { ...options, grade: "stable" } } }\n`, "electron-builder.cjs")
    expect(spread.status).toBe("no-op")
    expect(spread.warnings).toEqual([
      `snapcraft.${base} has a spread or computed key, so migrate-schema cannot read the options it adds; if they set v26 options, move them by hand ` +
        `(a GitHub vPrefixedTagName in its publish becomes tagNamePrefix). See ${CONFIG_CHANGES_URL}#githuboptions-gitlaboptions-vprefixedtagname`,
    ])
  })
})

// The v26 options a spread or computed key adds to a section are not visible; the build rejects them.
describe("migrateProgrammaticSource — a section with a spread or computed key", () => {
  test("is reported when no v26 option of it is visible", () => {
    const src =
      `const base = { identity: "X", hardenedRuntime: true, entitlements: "e.plist" }\nconst winBase = { signtoolOptions: { certificateFile: "c.pfx" } }\n` +
      `module.exports = { mac: { ...base, target: "dmg" }, win: { ...winBase, target: "nsis" } }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([
      `mac has a spread or computed key, so migrate-schema cannot read the options it adds; if they set v26 options, move them by hand (signing options into mac.sign). See ${CONFIG_CHANGES_URL}#macos-signing-macsign`,
      `win has a spread or computed key, so migrate-schema cannot read the options it adds; if they set v26 options, move them by hand (signtoolOptions / azureSignOptions into win.sign). See ${CONFIG_CHANGES_URL}#windows-signing-winsign`,
    ])
  })

  test.each<[string, string, string]>([
    ["linux", `{ [key]: true, target: "deb" }`, "linuxsyncdesktopname-always-synced"],
    ["squirrelWindows", `{ ...base }`, "squirrelwindowsnomsi"],
    ["appImage", `{ ...base, license: "l.txt" }`, "appimagesystemintegration"],
    ["nsis", `{ ...base, oneClick: false }`, "customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis"],
    ["toolsets", `{ ...base, nsis: "3.12" }`, "toolsets-null-rejected"],
    ["dmg", `{ ...base, title: "t" }`, "githuboptions-gitlaboptions-vprefixedtagname"],
    ["snapcraft", `{ ...base, base: "core22" }`, "githuboptions-gitlaboptions-vprefixedtagname"],
  ])("a spread or computed key in %s is reported", (key, value, anchor) => {
    const result = run(`const base = {}\nconst key = "k"\nmodule.exports = { ${key}: ${value} }\n`, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.warnings).toEqual([
      expect.stringMatching(new RegExp(`^${key} has a spread or computed key, so migrate-schema cannot read the options it adds; .* See ${CONFIG_CHANGES_URL}#${anchor}$`)),
    ])
  })

  test("a warning about another option of the section does not stand for its spread", () => {
    const result = run(`const base = {}\nmodule.exports = { win: { ...base, signExecutable: process.env.SIGN === "1" } }\n`, "electron-builder.cjs")
    expect(result.warnings.map(w => w.split(",")[0])).toEqual(["win.signExecutable is not a literal", "win has a spread or computed key"])
  })

  // the spread of base holds v26 signing options, which only the warning for the spread of mac names
  test.each<[string, string, string]>([
    ["mac.universal", `mac: { ...base, mergeASARs: true }`, "#macuniversal"],
    ["helper-bundle-id", `"helper-bundle-id": "com.x.helper", mac: { ...base }`, "#buildhelper-bundle-id"],
    ["mac.asar", `mac: { ...base, asarUnpack: ["m/**"] }`, "#asar-options-asar"],
    ["mac.fileOptions", `mac: { ...base, files: ["dist/**"] }`, "#file-options-fileoptions"],
  ])("a %s warning that names the spread of mac does not stand for it", (_name, members, anchor) => {
    const src = `const base = { identity: "X", hardenedRuntime: true }\nmodule.exports = { ${members} }\n`
    const result = run(src, "electron-builder.cjs")
    expect(result.code).toBe(src)
    expect(result.warnings).toEqual([expect.stringContaining(`${CONFIG_CHANGES_URL}${anchor}`), MAC_SECTION_SPREAD])
    expect(result.warnings[0]).toContain("spread or computed key")
  })

  test.each<[string, string]>([
    ["mac.sign", `mac: { ...base, identity: "Developer ID Application: X" }`],
    ["win.sign", `win: { ...base, signtoolOptions: { certificateFile: "c.pfx" } }`],
  ])("the %s warning, which links the migration section of the spread, stands for it", (_name, members) => {
    const result = run(`const base = {}\nmodule.exports = { ${members} }\n`, "electron-builder.cjs")
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain("spread or computed key")
  })
})

describe("migrateProgrammaticSource — build() calls", () => {
  const prelude = `import { build } from "electron-builder"\n`

  test.each<[string, string]>([
    ["a shorthand config", `const config = {\n  npmRebuild: true,\n}\nawait build({ config })\n`],
    ["a config declared in a function", `async function main() {\n  const config = {\n    npmRebuild: true,\n  }\n  await build({ config })\n}\nmain()\n`],
  ])("%s is migrated", (_name, src) => {
    const result = run(prelude + src, "build.mjs")
    expect(result.status).toBe("migrated")
    expect(result.code).toMatch(/nativeModules: \{\s*npmRebuild: true,/)
  })

  test("every build() call is migrated, and the export with them; changes and warnings name the config", () => {
    const src = `${prelude}export default {\n  electronCompile: true,\n}\nawait build({ targets: "a", config: {\n  nodeGypRebuild: true,\n} })\nawait build({ targets: "b", config: {\n  linux: { syncDesktopName: false },\n} })\n`
    const result = run(src, "build.mjs")
    expect(result.changes.map(c => c.description.split(":")[0])).toEqual(["export at line 2", "build() at line 5", "build() at line 8"])
    expect(result.warnings).toEqual([expect.stringMatching(/^build\(\) at line 8: linux.syncDesktopName: false/)])
    expect(result.code).not.toMatch(/electronCompile|nodeGypRebuild: true,\n} \}|syncDesktopName/)
    expect(run(result.code, "build.mjs").status).toBe("no-op")
  })

  test("an advisory of several configs is listed once", () => {
    const config = `{\n  win: { target: "nsis-web" },\n}`
    expect(run(`${prelude}await build({ config: ${config} })\nawait build({ config: ${config} })\n`, "build.mjs").advisories).toEqual([NSIS_WEB_ADVISORY])
  })

  test("a config the export and a build() call share is migrated once", () => {
    const result = run(`${prelude}const config = {\n  npmRebuild: true,\n}\nexport default config\nawait build({ config })\n`, "build.mjs")
    expect(result.status).toBe("migrated")
    expect(result.changes).toEqual([{ key: "npmRebuild", description: "moved npmRebuild → nativeModules.npmRebuild" }])
  })

  test("a build() call that loads a config file names the command that migrates it", () => {
    const result = run(`${prelude}await build({ config: "electron-builder.yml" })\n`, "build.mjs")
    expect(result.status).toBe("unsupported")
    expect(result.unsupportedReason).toBe(
      'this build() call loads its configuration from "electron-builder.yml"; run electron-builder migrate-schema --config electron-builder.yml'
    )
  })

  test("a build() config that is not an object literal is reported next to one that is migrated", () => {
    const result = run(`${prelude}await build({ config: {\n  npmRebuild: true,\n} })\nawait build({ config: makeConfig() })\n`, "build.mjs")
    expect(result.status).toBe("migrated")
    expect(result.warnings).toEqual([
      "build() at line 5 was not migrated: config is not an object literal — migrate it manually. See https://www.electron.build/docs/migration/v26-to-v27#step-1-run-the-automated-migrator",
    ])
  })

  // the nearest declaration of the name is the one a build() call passes
  test.each<[string, string]>([
    ["a declaration without an initializer", `async function main() {\n  let config\n  config = { nodeGypRebuild: true }\n  await build({ config })\n}\n`],
    ["a destructuring declaration", `async function main() {\n  const { config } = await import("./options.mjs")\n  await build({ config })\n}\n`],
    ["a parameter", `export async function release(config) {\n  await build({ config })\n}\n`],
    ["a destructured parameter", `export async function release({ targets, config }) {\n  await build({ targets, config })\n}\n`],
    ["a for-of variable", `for (const config of [{ nodeGypRebuild: true }]) {\n  await build({ config })\n}\n`],
    ["a for-in variable", `for (const config in { "electron-builder.yml": true }) {\n  await build({ config })\n}\n`],
    ["a for variable", `for (let config = { nodeGypRebuild: true }; config != null; config = null) {\n  await build({ config })\n}\n`],
    ["a catch binding", `try {\n  await main()\n} catch (config) {\n  await build({ config })\n}\n`],
  ])("a config held in %s of the same name as the exported one is reported as not migrated", (_name, body) => {
    const result = run(`${prelude}const config = {\n  npmRebuild: true,\n}\nexport default config\n${body}`, "build.mjs")
    expect(result.changes).toEqual([{ key: "npmRebuild", description: "moved npmRebuild → nativeModules.npmRebuild" }])
    expect(result.code.endsWith(`export default config\n${body}`)).toBe(true)
    expect(result.warnings).toEqual([
      expect.stringMatching(
        /^build\(\) at line \d+ was not migrated: config references "config", which is not an object literal declared in this file\. See https:\/\/www\.electron\.build\/docs\/migration\/v26-to-v27#step-1-run-the-automated-migrator$/
      ),
    ])
  })
})

describe("migrateProgrammaticSource — extends", () => {
  test.each<[string, string[]]>([
    [`extends: "./base.js"`, ["./base.js"]],
    [`extends: ["./a.js", base, "./b.yml"]`, ["./a.js", "./b.yml"]],
    [`extends: base`, []],
    [`appId: "a"`, []],
  ])("{ %s } gives %j, also when nothing is migrated", (body, expected) => {
    const result = run(`const base = "./c.js"\nmodule.exports = { ${body} }\n`, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.extendsSpecs).toEqual(expected)
  })

  // the build resolves such a value too, and migrate-schema cannot name the file it gives
  test.each<[string, string]>([
    [`extends: path.join(__dirname, "base.yml")`, "extends is not a string literal"],
    ["extends: `./${process.env.BASE}.yml`", "extends is not a string literal"],
    [`extends: ["./a.yml", base]`, "extends has an entry that is not a string literal"],
    [`extends: [...bases]`, "extends has an entry that is not a string literal"],
  ])("{ %s } is reported", (body, subject) => {
    const result = run(`const path = require("path")\nconst base = "./c.yml"\nconst bases = [base]\nmodule.exports = { ${body}, appId: "a" }\n`, "electron-builder.cjs")
    expect(result.status).toBe("no-op")
    expect(result.warnings).toEqual([
      `${subject}, so migrate-schema cannot tell which config file it names; if that file sets v26 options, run \`electron-builder migrate-schema --config <file>\` for it as well. ` +
        "See https://www.electron.build/docs/migration/v26-to-v27#step-1-run-the-automated-migrator",
    ])
  })

  test.each([`extends: null`, `extends: undefined`, `extends: ["./a.yml", null, undefined]`])("{ %s } is not reported", body => {
    expect(run(`module.exports = { ${body} }\n`, "electron-builder.cjs").warnings).toEqual([])
  })
})
