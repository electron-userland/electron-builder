import { createRequire } from "node:module"
import { ALL_PLATFORM_KEYS, FILE_OPTION_KEYS, NSIS_CONFIG_KEYS } from "app-builder-lib/internal"
import { isValidPublisherNameDn } from "builder-util-runtime"
import * as path from "path"
import {
  ASAR_PLATFORM_KEYS,
  AZURE_KNOWN_FIELDS,
  bareSignNullChange,
  customSignerOptionsWarning,
  ELECTRON_DOWNLOAD_DROPPED,
  ELECTRON_DOWNLOAD_DROPPED_REPLACEMENTS,
  electronDownloadDroppedWarning,
  excludesPdb,
  FEED_QUERY_ADVISORY,
  INSECURE_FEED_ADVISORY,
  isInsecureFeedEntry,
  fileOptionsChange,
  fileOptionsConflictWarning,
  FORCE_CODE_SIGNING_ADVISORY,
  GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY,
  INCLUDE_PDB_CHANGES,
  INCLUDE_PDB_NOT_BOOLEAN,
  includePdbManualStep,
  inheritedCustomSignerWarning,
  isAppDirFrom,
  isLegacyElectronDownloadKey,
  legacyKeyMessage,
  LINUX_TOOLS_MAC_ADVISORY,
  LINUX_TOOLS_MAC_REMOVED,
  MAC_ENTITLEMENTS_ADVISORY,
  MAC_NOTARIZE_TRUE_ADVISORY,
  MAC_NULL_MEANS_UNSET_FIELDS,
  MAC_SIGN_FIELDS,
  MAC_SIGN_REMOVED_FIELDS,
  MAC_UNIVERSAL_FIELDS,
  MAS_ENTITLEMENTS_ADVISORY,
  namesPdbFiles,
  normalizeTargetName,
  NSIS_PER_MACHINE_UPDATE_ADVISORY,
  NSIS_WEB_ADVISORY,
  pdbFilesPatternsAdvisory,
  platformExcludedExtsPdbChange,
  PORTABLE_DEBUG_LOGGING_DROPPED,
  RETIRED_APPIMAGE_PINS,
  retiredAppImagePinDescription,
  SNAP_BASES,
  SNAP_CORE24_UNSUPPORTED,
  toolsetNullRemovedDescription,
  v26IncludePdb,
  WIN_MISSING_PUBLISHER_NAME_ADVISORY,
  WIN_PUBLISHER_NAME_DN_ADVISORY,
  WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY,
} from "./migrate-schema.js"
import type { MigrationChange } from "./migrate-schema.js"

const _require = createRequire(import.meta.url)

/** The snapcraft keys of the bases whose options have a `publish`. */
const SNAPCRAFT_PUBLISH_BASES = ["core18", "core20", "core22", "core24"]

// `typescript` is intentionally NOT a dependency of electron-builder — it is loaded lazily (same
// pattern as js-yaml/json5/toml) and the feature degrades to manual steps when it is unavailable.
// Types are kept loose (`any`) on purpose so no `typescript` types are required at compile time.
const tsModuleCache = new Map<string, any | null>()
/**
 * The TypeScript compiler API the codemod uses: the project's in `projectDir`, else the one where electron-builder is installed (an npx or
 * global electron-builder has none next to it).
 */
export function loadTypeScript(projectDir: string): any | null {
  let ts = tsModuleCache.get(projectDir)
  if (ts === undefined) {
    ts = findTypeScriptCompilerApi(createRequire(path.join(projectDir, "package.json"))) ?? findTypeScriptCompilerApi(_require)
    tsModuleCache.set(projectDir, ts)
  }
  return ts
}

/**
 * The TypeScript 5 or 6 compiler API the codemod uses: the first of `typescript` and `@typescript/typescript6` (the TypeScript 6 API,
 * installable next to TypeScript 7) that `load` finds and that has it, or null. The `typescript` package of TypeScript 7 exports only `version`.
 */
export function findTypeScriptCompilerApi(load: (id: string) => unknown): any | null {
  for (const id of ["typescript", "@typescript/typescript6"]) {
    let candidate: any
    try {
      candidate = load(id)
    } catch {
      // not installed
      continue
    }
    if (typeof candidate?.createSourceFile === "function" && candidate.ScriptKind != null && candidate.SyntaxKind != null && candidate.ScriptTarget != null) {
      return candidate
    }
  }
  return null
}

export type ProgrammaticMigrationStatus = "migrated" | "no-op" | "unsupported"

export interface ProgrammaticMigrationResult {
  /** Rewritten source. Equal to the input when nothing changed or the config is unsupported. */
  readonly code: string
  readonly changes: MigrationChange[]
  readonly warnings: string[]
  /** Informational notices that are not config changes — they never affect `status` or trigger a file write. */
  readonly advisories: string[]
  readonly status: ProgrammaticMigrationStatus
  /** Set when status === "unsupported": why the config could not be auto-migrated. */
  readonly unsupportedReason?: string
  /** The string-literal entries of the `extends` of the migrated configs (the config files they are layered on). */
  readonly extendsSpecs: string[]
}

interface Edit {
  start: number
  end: number
  text: string
}

/** A config object literal of the file: the exported config or the `config` of a `build()` call. */
interface ConfigRoot {
  readonly objLit: any
  /** Where it is, e.g. "build() at line 12", prefixed to its changes and warnings when the file has several. */
  readonly label: string
  /** The variables it was resolved through, and `module.exports` or `exports.default` when it is exported through one of them. */
  readonly names: string[]
}

/**
 * Migrates a programmatic JS/TS electron-builder config (the same v26→v27 transforms as
 * {@link migrateConfig}) by surgically rewriting the source text. The TypeScript parser is used only
 * to locate node ranges; everything outside an edited range is preserved byte-for-byte, so comments,
 * imports, functions, and formatting are untouched.
 *
 * The exported config object and the `config` of each `build()` call are migrated, also when declared in a variable. Pure: source string in,
 * result out. No file I/O. Returns status "unsupported" (with the source unchanged) when the TypeScript compiler API is not installed (see
 * {@link loadTypeScript} for where it is looked up from `projectDir`) or no config reduces to an object literal (a function that builds the
 * object dynamically, spreads, computed keys, …).
 */
export function migrateProgrammaticSource(sourceText: string, fileName: string, projectDir: string): ProgrammaticMigrationResult {
  const ts = loadTypeScript(projectDir)
  if (ts == null) {
    return { code: sourceText, changes: [], warnings: [], advisories: [], extendsSpecs: [], status: "unsupported", unsupportedReason: "typescript-not-installed" }
  }

  const scriptKind = scriptKindFor(ts, fileName)
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, /* setParentNodes */ true, scriptKind)

  const codemod = new ConfigCodemod(ts, sf, sourceText)
  const located = codemod.locateConfigObjects()
  if (located.roots.length === 0) {
    return { code: sourceText, changes: [], warnings: [], advisories: [], extendsSpecs: [], status: "unsupported", unsupportedReason: located.reason }
  }

  codemod.runAll(located.roots, located.unread)
  const result = { changes: codemod.changes, warnings: codemod.warnings, advisories: codemod.advisories, extendsSpecs: codemod.extendsSpecs }
  if (codemod.edits.length === 0) {
    return { ...result, code: sourceText, status: "no-op" }
  }
  return { ...result, code: codemod.apply(), status: "migrated" }
}

function scriptKindFor(ts: any, fileName: string): any {
  const ext = path.extname(fileName).toLowerCase()
  switch (ext) {
    case ".ts":
    case ".cts":
    case ".mts":
      return ts.ScriptKind.TS
    case ".tsx":
      return ts.ScriptKind.TSX
    case ".jsx":
      return ts.ScriptKind.JSX
    default:
      return ts.ScriptKind.JS
  }
}

class ConfigCodemod {
  readonly edits: Edit[] = []
  readonly changes: MigrationChange[] = []
  readonly warnings: string[] = []
  readonly advisories: string[] = []
  readonly extendsSpecs: string[] = []
  /** The mas / masDev object literals whose signing fields ruleMacSigning leaves in place next to a custom signer they inherit. */
  private readonly signingFieldsLeftNextToInheritedSigner = new Set<any>()
  private indentUnit = "  "

  constructor(
    private readonly ts: any,
    private readonly sf: any,
    private readonly text: string
  ) {}

  // ── Locate the config object literals ─────────────────────────────────────

  /**
   * The config object literals of the file: the exported config and the `config` of each `build()` call (programmatic-usage.md), resolved
   * through the variables declared in the scopes around them; one that two of them share is listed once. `unread` lists the configs that do
   * not reduce to an object literal, with the reason.
   */
  locateConfigObjects(): { roots: ConfigRoot[]; unread: Array<{ label: string; reason: string }>; reason: string } {
    const ts = this.ts
    // `exportTarget`: module.exports or exports.default, whose properties a later assignment may set
    const candidates: Array<{ expr: any; label: string; exportTarget?: string }> = []
    const lineOf = (node: any) => this.sf.getLineAndCharacterOfPosition(this.start(node)).line + 1

    for (const stmt of this.sf.statements) {
      if (ts.isExportAssignment(stmt)) {
        // `export default <expr>` and `export = <expr>`
        candidates.push({ expr: stmt.expression, label: `export at line ${lineOf(stmt)}` })
      } else if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression) && stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const lhs = stmt.expression.left
        if (this.isModuleExportsTarget(lhs)) {
          candidates.push({ expr: stmt.expression.right, label: `export at line ${lineOf(stmt)}`, exportTarget: this.moduleExportsTargetName(lhs) })
        }
      } else if (ts.isFunctionDeclaration(stmt) && this.hasDefaultExport(stmt)) {
        // `export default function () { return {...} }`
        const lit = this.literalFromFunctionLike(stmt)
        if (lit != null) {
          candidates.push({ expr: lit, label: `export at line ${lineOf(stmt)}` })
        }
      }
    }

    // `build({ config })` calls. Search the whole tree.
    this.forEachDescendant(this.sf, node => {
      const cfg = this.configArgOfBuildCall(node)
      if (cfg != null) {
        candidates.push({ expr: cfg, label: `build() at line ${lineOf(node)}` })
      }
    })

    const roots: ConfigRoot[] = []
    const unread: Array<{ label: string; reason: string }> = []
    let reason = "no electron-builder config object literal found (expected a default/module.exports object export or a build({ config }) call)"
    for (const { expr, label, exportTarget } of candidates) {
      const names: string[] = exportTarget == null ? [] : [exportTarget]
      const configPath = this.unwrap(expr)
      const resolved: { objLit?: any; reason?: string } =
        label.startsWith("build()") && ts.isStringLiteralLike(configPath)
          ? { reason: `this build() call loads its configuration from "${configPath.text}"; run electron-builder migrate-schema --config ${configPath.text}` }
          : this.resolveToObjectLiteral(expr, 0, names)
      if (resolved.objLit == null) {
        reason = resolved.reason ?? reason
        unread.push({ label, reason })
        continue
      }
      const known = roots.find(it => it.objLit === resolved.objLit)
      if (known == null) {
        roots.push({ objLit: resolved.objLit, label, names })
      } else {
        known.names.push(...names)
      }
    }
    return { roots, unread, reason }
  }

  private isModuleExportsTarget(lhs: any): boolean {
    const ts = this.ts
    if (!ts.isPropertyAccessExpression(lhs)) {
      return false
    }
    // module.exports = ...  OR  exports.default = ...
    if (ts.isIdentifier(lhs.expression) && lhs.expression.text === "module" && lhs.name.text === "exports") {
      return true
    }
    if (ts.isIdentifier(lhs.expression) && lhs.expression.text === "exports" && lhs.name.text === "default") {
      return true
    }
    return false
  }

  /** "module.exports" or "exports.default", for a node that isModuleExportsTarget accepts. */
  private moduleExportsTargetName(lhs: any): string {
    return `${lhs.expression.text}.${lhs.name.text}`
  }

  private hasDefaultExport(node: any): boolean {
    const ts = this.ts
    const mods = node.modifiers
    if (mods == null) {
      return false
    }
    let hasExport = false
    let hasDefault = false
    for (const m of mods) {
      if (m.kind === ts.SyntaxKind.ExportKeyword) {
        hasExport = true
      }
      if (m.kind === ts.SyntaxKind.DefaultKeyword) {
        hasDefault = true
      }
    }
    return hasExport && hasDefault
  }

  private configArgOfBuildCall(node: any): any | null {
    const ts = this.ts
    if (!ts.isCallExpression(node)) {
      return null
    }
    const callee = node.expression
    const isBuild = (ts.isIdentifier(callee) && callee.text === "build") || (ts.isPropertyAccessExpression(callee) && callee.name.text === "build")
    if (!isBuild || node.arguments.length === 0) {
      return null
    }
    const arg0 = node.arguments[0]
    if (!ts.isObjectLiteralExpression(arg0)) {
      return null
    }
    const configProp = this.getProp(arg0, "config")
    if (configProp != null && ts.isShorthandPropertyAssignment(configProp)) {
      return configProp.name
    }
    return configProp != null && ts.isPropertyAssignment(configProp) ? configProp.initializer : null
  }

  /** Resolves `expr` to the config object literal, through variables (whose names are added to `names`) and functions that return one. */
  private resolveToObjectLiteral(expr: any, depth: number, names: string[]): { objLit?: any; reason?: string } {
    const ts = this.ts
    if (depth > 6) {
      return { reason: "config could not be resolved (too many indirections)" }
    }
    const node = this.unwrap(expr)
    if (ts.isObjectLiteralExpression(node)) {
      if (this.hasSpreadOrComputed(node)) {
        return { reason: "config object uses a spread (`...`) or computed key, which cannot be migrated automatically" }
      }
      return { objLit: node }
    }
    if (ts.isIdentifier(node)) {
      const init = this.findVariableInitializer(node.text, node)
      if (init == null) {
        return { reason: `config references "${node.text}", which is not an object literal declared in this file` }
      }
      names.push(node.text)
      return this.resolveToObjectLiteral(init, depth + 1, names)
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const lit = this.literalFromFunctionLike(node)
      if (lit == null) {
        return { reason: "config is a function that does not return a single object literal — migrate it manually" }
      }
      return this.resolveToObjectLiteral(lit, depth + 1, names)
    }
    return { reason: "config is not an object literal — migrate it manually" }
  }

  /** Unwraps parentheses and type-only wrappers (`as`, `satisfies`, `!`, `<T>x`) to the inner expression. */
  private unwrap(node: any): any {
    const ts = this.ts
    let n = node
    for (;;) {
      if (
        ts.isParenthesizedExpression(n) ||
        ts.isAsExpression(n) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(n)) ||
        ts.isNonNullExpression(n) ||
        ts.isTypeAssertionExpression?.(n)
      ) {
        n = n.expression
      } else {
        return n
      }
    }
  }

  private hasSpreadOrComputed(objLit: any): boolean {
    return objLit.properties.some((p: any) => this.isSpreadOrComputed(p))
  }

  private isSpreadOrComputed(prop: any): boolean {
    return this.ts.isSpreadAssignment(prop) || (prop.name != null && this.ts.isComputedPropertyName(prop.name))
  }

  /**
   * The initializer of the variable `name` declared in the nearest block, case clause or file around `from`. Null when that declaration has
   * no initializer or destructures, or when a parameter, a loop variable or a catch binding of an enclosing scope declares `name` first.
   */
  private findVariableInitializer(name: string, from: any): any | null {
    const ts = this.ts
    for (let scope = from.parent; scope != null; scope = scope.parent) {
      if (ts.isFunctionLike(scope)) {
        if (scope.parameters.some((p: any) => this.bindsName(p.name, name))) {
          return null
        }
      } else if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
        const list = scope.initializer
        if (list != null && ts.isVariableDeclarationList(list) && list.declarations.some((d: any) => this.bindsName(d.name, name))) {
          return null
        }
      } else if (ts.isCatchClause(scope)) {
        if (scope.variableDeclaration != null && this.bindsName(scope.variableDeclaration.name, name)) {
          return null
        }
      } else if (ts.isBlock(scope) || ts.isModuleBlock(scope) || ts.isSourceFile(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
        for (const stmt of scope.statements) {
          if (!ts.isVariableStatement(stmt)) {
            continue
          }
          for (const decl of stmt.declarationList.declarations) {
            if (this.bindsName(decl.name, name)) {
              return ts.isIdentifier(decl.name) ? (decl.initializer ?? null) : null
            }
          }
        }
      }
    }
    return null
  }

  /** True when a binding name (an identifier, or an object or array destructuring pattern) declares `name`. */
  private bindsName(binding: any, name: string): boolean {
    const ts = this.ts
    if (ts.isIdentifier(binding)) {
      return binding.text === name
    }
    return (
      (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) && binding.elements.some((el: any) => !ts.isOmittedExpression(el) && this.bindsName(el.name, name))
    )
  }

  /** Returns the single object-literal expression a function-like trivially yields, or null. */
  private literalFromFunctionLike(fn: any): any | null {
    const ts = this.ts
    const body = fn.body
    if (body == null) {
      return null
    }
    if (!ts.isBlock(body)) {
      // arrow expression body: `() => ({...})` / `() => obj`
      return body
    }
    const returns: any[] = []
    this.collectReturns(body, returns)
    if (returns.length !== 1 || returns[0].expression == null) {
      return null
    }
    return returns[0].expression
  }

  private collectReturns(node: any, out: any[]): void {
    const ts = this.ts
    const visit = (n: any): void => {
      // Don't descend into nested functions — their returns are not the config's.
      if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)) {
        return
      }
      if (ts.isReturnStatement(n)) {
        out.push(n)
      }
      n.forEachChild(visit)
    }
    node.forEachChild(visit)
  }

  private forEachDescendant(node: any, cb: (n: any) => void): void {
    const visit = (n: any): void => {
      cb(n)
      n.forEachChild(visit)
    }
    node.forEachChild(visit)
  }

  // ── Run all rules ─────────────────────────────────────────────────────────

  /**
   * Runs the rules on each config. With several, each change and warning names the config it is about. A config the file passes that is not an
   * object literal is reported, and so is an assignment to the properties of a config variable after its declaration.
   */
  runAll(roots: ConfigRoot[], unread: Array<{ label: string; reason: string }>): void {
    for (const { objLit, label } of roots) {
      const firstChange = this.changes.length
      const firstWarning = this.warnings.length
      this.run(objLit)
      if (roots.length > 1) {
        for (let i = firstChange; i < this.changes.length; i++) {
          this.changes[i] = { ...this.changes[i], description: `${label}: ${this.changes[i].description}` }
        }
        for (let i = firstWarning; i < this.warnings.length; i++) {
          this.warnings[i] = `${label}: ${this.warnings[i]}`
        }
      }
    }
    for (const it of unread) {
      this.warnings.push(`${it.label} was not migrated: ${it.reason}. See https://www.electron.build/docs/migration/v26-to-v27#step-1-run-the-automated-migrator`)
    }
    this.warnAboutLaterUses(new Set(roots.flatMap(it => it.names)))
    const advisories = [...new Set(this.advisories)]
    this.advisories.splice(0, this.advisories.length, ...advisories)
  }

  /**
   * Warns about the properties of a config variable, or of the module.exports / exports.default a config is exported through, that are
   * assigned after its declaration (`config.mac = …`, `module.exports.mac = …`, `Object.assign(config, …)`), and about a later use of an
   * option the codemod moved or removed (`config.files.push(…)`, `delete config.npmRebuild`), which no longer finds it there.
   */
  private warnAboutLaterUses(names: Set<string>): void {
    const ts = this.ts
    const warned = new Set<string>()
    const changedKeys = [...new Set(this.changes.map(it => it.key))]
    // the variable, or module.exports / exports.default, whose properties `expr` reads
    const variableOf = (expr: any): string | null => {
      let target = expr
      while (!this.isModuleExportsTarget(target) && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) {
        target = target.expression
      }
      return this.isModuleExportsTarget(target) ? this.moduleExportsTargetName(target) : ts.isIdentifier(target) ? target.text : null
    }
    const isAssignment = (n: any): boolean =>
      ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    this.forEachDescendant(this.sf, node => {
      let warning: string | null = null
      if (
        isAssignment(node) &&
        (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) &&
        // `module.exports = …` exports the config
        !this.isModuleExportsTarget(node.left) &&
        names.has(variableOf(node.left) ?? "")
      ) {
        warning = `${this.text.slice(this.start(node.left), node.left.end)} is assigned after the declaration, which migrate-schema does not read; check it for v26 options by hand.`
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Object" &&
        node.expression.name.text === "assign" &&
        node.arguments.length > 0 &&
        names.has(variableOf(node.arguments[0]) ?? "")
      ) {
        const target = this.text.slice(this.start(node.arguments[0]), node.arguments[0].end)
        warning = `Object.assign(${target}, …) adds options to ${target} after the declaration, which migrate-schema does not read; check them for v26 options by hand.`
      } else if (
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        // the outermost access of a chain (`config.files.push`, not `config.files`) that is not assigned to, which the branch above reports
        !((ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent)) && node.parent.expression === node) &&
        !(isAssignment(node.parent) && node.parent.left === node) &&
        names.has(variableOf(node) ?? "")
      ) {
        // the option path the chain reads, up to its first computed segment
        const segments: string[] = []
        for (
          let target = node;
          !this.isModuleExportsTarget(target) && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target));
          target = target.expression
        ) {
          const segment = ts.isPropertyAccessExpression(target) ? target.name.text : ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression.text : null
          if (segment == null) {
            segments.length = 0
          } else {
            segments.unshift(segment)
          }
        }
        const optionPath = segments.join(".")
        const key = changedKeys.find(it => optionPath === it || optionPath.startsWith(`${it}.`))
        if (key != null) {
          warning = `${this.text.slice(this.start(node), node.end)} uses ${key}, which migrate-schema moved or removed; update it by hand.`
        }
      }
      if (warning != null && !warned.has(warning)) {
        warned.add(warning)
        this.warnings.push(`${warning} See https://www.electron.build/docs/migration/v27-config-changes`)
      }
    })
  }

  run(root: any): void {
    this.indentUnit = this.detectIndentUnit(root)
    const firstWarning = this.warnings.length
    this.ruleUnreadableSections(root)
    this.collectExtends(root)
    this.ruleRemoveKeys(root, ["electronCompile"], "removed electronCompile (unsupported since v27; migrate to electron-vite, esbuild, or webpack)")
    this.ruleRemoveKeys(root, ["framework", "nodeVersion", "launchUiVersion"], key => `removed ${key} (Electron is the only supported framework in v27)`)
    const disableDefaultIgnoredFilesDesc = "removed disableDefaultIgnoredFiles (in v27, include a default-excluded file via an explicit `fileOptions.files` glob, e.g. `**/*.obj`)"
    this.ruleRemoveKeys(root, ["disableDefaultIgnoredFiles"], disableDefaultIgnoredFilesDesc)
    // mas/masDev are MacConfiguration-derived, so they accept the (now-removed) key too.
    for (const platform of ["mac", "mas", "masDev", "win", "linux"]) {
      const p = this.getObjectProp(root, platform)
      if (p != null) {
        this.ruleRemoveKeys(p, ["disableDefaultIgnoredFiles"], disableDefaultIgnoredFilesDesc)
      }
    }
    this.ruleSyncDesktopName(root)
    this.ruleNativeModules(root)
    // Edits only apply at the end, so platform asar reads the root keys as they were.
    const rootAsarMoved = this.ruleAsar(root)
    for (const platform of ASAR_PLATFORM_KEYS) {
      const p = this.getObjectProp(root, platform)
      if (p != null) {
        this.rulePlatformAsar(root, p, platform, rootAsarMoved)
      }
    }
    this.ruleAppImageSystemIntegration(root)
    this.rulePublish(root, "publish")
    // publish nested in any platform/target section (mac, win, nsis, dmg, …). `snap` is skipped: ruleSnap
    // re-emits its properties, which would overlap an edit made inside it, and applies this rule's edits to the publish it moves.
    for (const prop of root.properties) {
      const name = this.propName(prop)
      const obj = name != null && name !== "snap" ? this.getObjectProp(root, name) : null
      if (obj != null) {
        this.rulePublish(obj, "publish", name + ".")
      }
    }
    // snapcraft.<base>.publish: accepted by the v26 and v27 schemas, though the snap target reads only snapcraft.publish
    const snapcraft = this.getObjectProp(root, "snapcraft")
    for (const base of SNAPCRAFT_PUBLISH_BASES) {
      const options = snapcraft == null ? null : this.getObjectProp(snapcraft, base)
      if (options != null) {
        this.rulePublish(options, "publish", `snapcraft.${base}.`)
      }
    }
    this.ruleSnap(root)
    this.ruleHelperBundleId(root)
    this.ruleSquirrelNoMsi(root)
    this.ruleCustomNsis(root)
    this.ruleWinSign(root)
    // As in migrateConfig: a masDev that sets an identity and inherits the custom signer of mac through a mas without a sign was signed with that
    // signer in v26, also when mas set identity: null, which the identity of masDev replaced (ruleMacSigning reads passesSignerToMasDev only for a
    // mas without a sign that inherits the custom signer of mac).
    const masDev = this.getObjectProp(root, "masDev")
    const masDevIdentity = masDev == null ? null : this.getProp(masDev, "identity")
    const masDevSetsIdentity = masDev != null && this.hasNoSign(masDev) && masDevIdentity != null && !this.isNullMember(masDevIdentity) && !this.isUndefinedMember(masDevIdentity)
    // the sign of each section after ruleMacSigning: a mas / masDev section without a sign of its own inherits the nearest one before it (mac →
    // mas → masDev), as migrateConfig reads it after migrating the sections before it
    const migratedSigns = new Map<string, "custom" | "other">()
    for (const platform of ["mac", "mas", "masDev"]) {
      const p = this.getObjectProp(root, platform)
      if (p != null) {
        const parent = (platform === "masDev" ? ["mas", "mac"] : platform === "mas" ? ["mac"] : []).find(it => migratedSigns.has(it))
        const inheritedCustomSigner = parent != null && migratedSigns.get(parent) === "custom" ? parent : undefined
        const sign = this.ruleMacSigning(p, platform, inheritedCustomSigner, platform === "mas" && masDevSetsIdentity)
        if (sign != null) {
          migratedSigns.set(platform, sign)
        }
        this.ruleMacUniversal(p, platform)
      }
    }
    this.ruleElectronDownload(root)
    this.ruleToolsets(root)
    // ruleFileOptions adds the excludedExts entry ruleIncludePdb returns to the root fileOptions it may create for the flat keys.
    this.ruleFileOptions(root, "", this.ruleIncludePdb(root))
    for (const platform of ALL_PLATFORM_KEYS) {
      const p = this.getObjectProp(root, platform)
      if (p != null) {
        this.ruleFileOptions(p, `${platform}.`)
      }
    }
    // after the rules, which may already name the spread or computed key of a section
    this.ruleSectionSpreads(root, firstWarning)
    this.ruleNsisWebAdvisory(root)
    this.ruleMacEntitlementsAdvisory(root)
    this.ruleNsisPerMachineAdvisory(root)
    this.ruleWinSignHookPublisherNameAdvisory(root)
    this.ruleWinPublisherNameDnAdvisory(root)
    this.ruleWinMissingPublisherNameAdvisory(root)
    this.ruleFeedQueryAdvisory(root)
    this.ruleInsecureFeedAdvisory(root)
    this.rulePdbFilesPatternsAdvisory(root)
    this.ruleForceCodeSigningAdvisory(root)
    this.ruleMacNotarizeTrueAdvisory(root)
  }

  // ── Rules ───────────────────────────────────────────────────────────────

  /**
   * The sections with v26 options that the rules rewrite, each with its object literal parent, its name in the warnings, what to change by
   * hand and the anchor of its v27-config-changes section: the sections of the rules, the other sections that have a `publish` (for its
   * GitHub entries), and the bases of a snapcraft object literal, which have one too.
   */
  private rewrittenSections(root: any): Array<{ parent: any; key: string; name: string; hint: string; anchor: string }> {
    const customNsisHint = "customNsisBinary / customNsisResources become toolsets.nsis"
    const customNsisAnchor = "customnsisbinary-and-customnsisresources-replaced-by-toolsetsnsis"
    const publishHint = "a GitHub vPrefixedTagName in its publish becomes tagNamePrefix"
    const publishAnchor = "githuboptions-gitlaboptions-vprefixedtagname"
    const sections: Array<[string, string, string]> = [
      ["mac", "signing options into mac.sign", "macos-signing-macsign"],
      ["mas", "signing options into mas.sign", "macos-signing-macsign"],
      ["masDev", "signing options into masDev.sign", "macos-signing-macsign"],
      ["win", "signtoolOptions / azureSignOptions into win.sign", "windows-signing-winsign"],
      ["linux", "remove syncDesktopName", "linuxsyncdesktopname-always-synced"],
      ["squirrelWindows", "noMsi becomes msi, inverted", "squirrelwindowsnomsi"],
      ["appImage", "remove systemIntegration", "appimagesystemintegration"],
      ["nsis", customNsisHint, customNsisAnchor],
      ["nsisWeb", customNsisHint, customNsisAnchor],
      ["portable", customNsisHint, customNsisAnchor],
      ["toolsets", "remove null values and linuxToolsMac", "toolsets-null-rejected"],
      ...["apk", "appx", "deb", "dmg", "flatpak", "freebsd", "msi", "msiWrapped", "msix", "p5p", "pacman", "pkg", "rpm", "snapcraft"].map((key): [string, string, string] => [
        key,
        publishHint,
        publishAnchor,
      ]),
    ]
    const snapcraft = this.getObjectProp(root, "snapcraft")
    return [
      ...sections.map(([key, hint, anchor]) => ({ parent: root, key, name: key, hint, anchor })),
      ...(snapcraft == null ? [] : SNAPCRAFT_PUBLISH_BASES.map(base => ({ parent: snapcraft, key: base, name: `snapcraft.${base}`, hint: publishHint, anchor: publishAnchor }))),
    ]
  }

  /**
   * Warns for each section with v26 options that the rules rewrite which is set to a value they cannot read (a shorthand, a method, a call, a
   * condition, …): it is left as it is, and the build rejects the v26 options it may set.
   */
  private ruleUnreadableSections(root: any): void {
    const ts = this.ts
    for (const { parent, key, name, hint, anchor } of this.rewrittenSections(root)) {
      const prop = this.getProp(parent, key)
      const value = prop == null ? null : this.memberValue(prop)
      if (prop != null && (value == null || !(this.isLiteral(value) || this.isNullish(value) || ts.isTemplateExpression(value)))) {
        this.warnings.push(
          `${name} is not an object literal, so migrate-schema cannot read it; if it sets v26 options, move them by hand (${hint}). ` +
            `See https://www.electron.build/docs/migration/v27-config-changes#${anchor}`
        )
      }
    }
  }

  /**
   * Warns for each section of {@link rewrittenSections} that is an object literal with a spread or computed key: the rules cannot read the
   * options it adds, and the build rejects the v26 options among them. A section that a warning since `firstWarning` already names for its
   * spread or computed key, with the anchor of its migration section (e.g. the win.sign warning), is skipped: a warning about another option of
   * the section (helper-bundle-id, universal, asar, fileOptions) does not say that the spread may set the v26 options of the section.
   */
  private ruleSectionSpreads(root: any, firstWarning: number): void {
    for (const { parent, key, name, hint, anchor } of this.rewrittenSections(root)) {
      const section = this.getObjectProp(parent, key)
      const named = (warning: string) =>
        (warning.startsWith(`${name}.`) || warning.startsWith(`${name} `)) && warning.includes("spread or computed key") && warning.includes(`#${anchor}`)
      if (section == null || !this.hasSpreadOrComputed(section) || this.warnings.slice(firstWarning).some(named)) {
        continue
      }
      this.warnings.push(
        `${name} has a spread or computed key, so migrate-schema cannot read the options it adds; if they set v26 options, move them by hand (${hint}). ` +
          `See https://www.electron.build/docs/migration/v27-config-changes#${anchor}`
      )
    }
  }

  /** Collects the string-literal `extends` entries of a config, and warns for an entry that is not one (or null / undefined). */
  private collectExtends(root: any): void {
    const value = this.propValue(root, "extends")
    const isList = value !== undefined && this.ts.isArrayLiteralExpression(value)
    const entries = isList ? value.elements.map((el: any) => this.unwrap(el)) : [value]
    let unread = false
    for (const entry of entries) {
      if (entry !== undefined && this.ts.isStringLiteralLike(entry)) {
        this.extendsSpecs.push(entry.text)
      } else if (entry !== undefined && !this.isNullish(entry)) {
        unread = true
      }
    }
    if (unread) {
      this.warnings.push(
        `${isList ? "extends has an entry that is not a string literal" : "extends is not a string literal"}, so migrate-schema cannot tell which config file it names; ` +
          "if that file sets v26 options, run `electron-builder migrate-schema --config <file>` for it as well. " +
          "See https://www.electron.build/docs/migration/v26-to-v27#step-1-run-the-automated-migrator"
      )
    }
  }

  // Advisory only — adds no edit, so an nsis-web-only config stays a "no-op" and is never rewritten.
  private ruleNsisWebAdvisory(root: any): void {
    if (this.detectTarget(root, "win", ["nsis-web"])) {
      this.advisories.push(NSIS_WEB_ADVISORY)
    }
  }

  // Advisory only. Mirrors migrateConfig: MAC_ENTITLEMENTS_ADVISORY for a mac section and MAS_ENTITLEMENTS_ADVISORY for a mas or masDev
  // section whose build signs the app or its nested code with electron-builder's defaults: the sign it reads names no entitlements or no
  // entitlementsInherit file (null and "" are unset, as in the build), and its identity is not null (skip signing). That sign follows
  // mergeMasConfig, which merges the sign of mac, mas and masDev in this order, up to the section: a sign object merges into the sign object
  // before it, a custom signer (a string or a function) replaces the sign before it, and a later sign replaces the custom signer. A member at
  // the v26 location goes over the one under `sign`, as the migration moves it there, unless ruleMacSigning leaves it in place next to an
  // inherited custom signer, and a member set to undefined is unset, as deepAssign skips it. A sign that is not an object literal, null or
  // undefined is a custom signer (a JS config usually passes a function or an imported module), which names no entitlements file.
  private ruleMacEntitlementsAdvisory(root: any): void {
    const ts = this.ts
    const cascade = ["mac", "mas", "masDev"]
    const member = (holder: any, name: string) => {
      const prop = holder == null ? null : this.getProp(holder, name)
      return prop == null || this.isUndefinedMember(prop) ? null : prop
    }
    const usesDefaults = (platform: string): boolean => {
      if (this.getObjectProp(root, platform) == null) {
        return false
      }
      // the members of the sign its build reads: a custom signer replaces the members before it and sets none, and the members a later
      // section sets go over the ones before them
      const members = new Map<string, any>()
      for (const name of cascade.slice(0, cascade.indexOf(platform) + 1)) {
        const section = this.getObjectProp(root, name)
        if (section == null || this.signingFieldsLeftNextToInheritedSigner.has(section)) {
          continue
        }
        const signProp = this.getProp(section, "sign")
        const signValue = signProp == null ? undefined : this.memberValue(signProp)
        if (signProp != null && (signValue == null || !(ts.isObjectLiteralExpression(signValue) || this.isNullish(signValue)))) {
          members.clear()
          continue
        }
        const sign = this.objectLiteral(signValue)
        for (const key of ["identity", "entitlements", "entitlementsInherit"]) {
          const prop = member(section, key) ?? member(sign, key)
          if (prop != null) {
            members.set(key, prop)
          }
        }
      }
      const names = (key: string) => {
        const value = members.has(key) ? this.memberValue(members.get(key)) : null
        return members.has(key) && !(value != null && (value.kind === ts.SyntaxKind.NullKeyword || this.scalarLiteral(value) === ""))
      }
      return !this.isNullMember(members.get("identity")) && !(names("entitlements") && names("entitlementsInherit"))
    }
    if (usesDefaults("mac")) {
      this.advisories.push(MAC_ENTITLEMENTS_ADVISORY)
    }
    if (usesDefaults("mas") || usesDefaults("masDev")) {
      this.advisories.push(MAS_ENTITLEMENTS_ADVISORY)
    }
  }

  // Advisory only. Mirrors migrateConfig: nsis.perMachine or nsisWeb.perMachine is literally true (a non-literal value is not read).
  private ruleNsisPerMachineAdvisory(root: any): void {
    const ts = this.ts
    if (["nsis", "nsisWeb"].some(name => this.propValue(this.objectLiteral(this.propValue(root, name)), "perMachine")?.kind === ts.SyntaxKind.TrueKeyword)) {
      this.advisories.push(NSIS_PER_MACHINE_UPDATE_ADVISORY)
    }
  }

  /**
   * The win.sign object literal that migrateConfig produces: win.sign when set, otherwise the v26 win.azureSignOptions (else
   * win.signtoolOptions) moved into it, unless signExecutable / signAndEditExecutable: false disabled signing. Returns its field reader
   * (a field migrateConfig moves into additionalMetadata reads as undefined), or null when it is not an object literal.
   */
  private migratedWinSign(win: any): ((name: string) => any) | null {
    const ts = this.ts
    const isNullish = (v: any) => v === undefined || v.kind === ts.SyntaxKind.NullKeyword
    // A non-literal flag may be false, so it counts as false.
    const isFalseOrUnread = (v: any) => v !== undefined && (v.kind === ts.SyntaxKind.FalseKeyword || !this.isLiteral(v))
    const winSign = this.propValue(win, "sign")
    let legacy: "azure" | "signtool" | null = null
    let sign: any = null
    if (!isNullish(winSign)) {
      sign = this.objectLiteral(winSign)
    } else if (!["signExecutable", "signAndEditExecutable"].some(k => isFalseOrUnread(this.propValue(win, k)))) {
      const azure = this.propValue(win, "azureSignOptions")
      legacy = isNullish(azure) ? "signtool" : "azure"
      sign = this.objectLiteral(legacy === "azure" ? azure : this.propValue(win, "signtoolOptions"))
    }
    if (sign == null) {
      return null
    }
    // migrateConfig moves a string-valued azureSignOptions field that is not a known Azure option into additionalMetadata (a value the AST
    // cannot read may be a string).
    return (name: string) => {
      const v = this.propValue(sign, name)
      return legacy === "azure" && v !== undefined && !AZURE_KNOWN_FIELDS.has(name) && (!this.isLiteral(v) || ts.isStringLiteralLike(v) || ts.isTemplateExpression(v))
        ? undefined
        : v
    }
  }

  // Advisory only. Mirrors migrateConfig on the win.sign it produces (see migratedWinSign).
  private ruleWinSignHookPublisherNameAdvisory(root: any): void {
    const ts = this.ts
    const isNullish = (v: any) => v === undefined || v.kind === ts.SyntaxKind.NullKeyword
    // A non-literal flag may be false, so it counts as false (no advisory).
    const isFalseOrUnread = (v: any) => v !== undefined && (v.kind === ts.SyntaxKind.FalseKeyword || !this.isLiteral(v))
    const win = this.objectLiteral(this.propValue(root, "win"))
    if (win == null) {
      return
    }
    // A sign value that is not an object literal may carry publisherName or a certificate (a spread in one counts as a publisherName below).
    const field = this.migratedWinSign(win)
    if (field == null) {
      return
    }
    // Any value but null or a non-string literal counts as a hook: a JS config usually passes a function or an imported module.
    const hook = field("sign")
    if (isNullish(hook) || (this.isLiteral(hook) && !ts.isStringLiteralLike(hook))) {
      return
    }
    // Mere presence suppresses: publisherName with any value (null too). A certificate in the config doesn't: a hook needs publisherName.
    if (field("publisherName") !== undefined || isFalseOrUnread(this.propValue(win, "verifyUpdateCodeSignature"))) {
      return
    }
    this.advisories.push(WIN_SIGN_HOOK_PUBLISHER_NAME_ADVISORY)
  }

  // Advisory only. Mirrors migrateConfig on the win.sign it produces (see migratedWinSign): a publisherName (or an entry of a publisherName
  // array literal) that is a string literal but not a distinguished name, or another literal (no string at all). A value
  // the AST cannot read is skipped; publisherName: null is the opt-out.
  private ruleWinPublisherNameDnAdvisory(root: any): void {
    const ts = this.ts
    const win = this.objectLiteral(this.propValue(root, "win"))
    const field = win == null ? null : this.migratedWinSign(win)
    const value = field == null ? undefined : field("publisherName")
    if (value === undefined) {
      return
    }
    const publisherName = this.unwrap(value)
    if (publisherName.kind === ts.SyntaxKind.NullKeyword) {
      return
    }
    const entries = ts.isArrayLiteralExpression(publisherName) ? publisherName.elements.map((el: any) => this.unwrap(el)) : [publisherName]
    const isInvalid = (entry: any) => (ts.isStringLiteralLike(entry) ? !isValidPublisherNameDn(entry.text) : this.isLiteral(entry))
    if (entries.some(isInvalid)) {
      this.advisories.push(WIN_PUBLISHER_NAME_DN_ADVISORY)
    }
  }

  // Advisory only. Mirrors migrateConfig on the win.sign it produces (see migratedWinSign): win.sign: false / null (also a v26
  // signExecutable / signAndEditExecutable: false, which migrates to win.sign: false when win.sign is unset) or a publisherName: null,
  // unless win.verifyUpdateCodeSignature is false. Only literals count: a value the AST cannot read may resolve a publisherName.
  private ruleWinMissingPublisherNameAdvisory(root: any): void {
    const ts = this.ts
    const win = this.objectLiteral(this.propValue(root, "win"))
    if (win == null) {
      return
    }
    const kind = (v: any) => (v === undefined ? undefined : this.unwrap(v).kind)
    const verify = this.propValue(win, "verifyUpdateCodeSignature")
    // a value that is not a literal may be false
    if (verify !== undefined && (kind(verify) === ts.SyntaxKind.FalseKeyword || !this.isLiteral(verify))) {
      return
    }
    const isNullish = (v: any) => v === undefined || kind(v) === ts.SyntaxKind.NullKeyword
    const winSign = this.propValue(win, "sign")
    let missing: boolean
    if (!isNullish(winSign)) {
      missing = kind(winSign) === ts.SyntaxKind.FalseKeyword
    } else if (["signExecutable", "signAndEditExecutable"].some(k => kind(this.propValue(win, k)) === ts.SyntaxKind.FalseKeyword)) {
      // migrates to win.sign: false
      missing = true
    } else {
      // win.sign: null stays null unless migrateConfig moves v26 signing options into it
      missing = winSign !== undefined && ["signtoolOptions", "azureSignOptions"].every(k => isNullish(this.propValue(win, k)))
    }
    if (!missing) {
      const field = this.migratedWinSign(win)
      missing = field != null && kind(field("publisherName")) === ts.SyntaxKind.NullKeyword
    }
    if (missing) {
      this.advisories.push(WIN_MISSING_PUBLISHER_NAME_ADVISORY)
    }
  }

  // Advisory only, for the publish entries migrateConfig walks (see publishEntries).
  private ruleFeedQueryAdvisory(root: any): void {
    const ts = this.ts
    // A non-literal url is not read, but a template's static text is: a "?" there is in every url the template produces.
    const urlHasQuery = (url: any): boolean =>
      url !== undefined &&
      (ts.isStringLiteralLike(url)
        ? url.text.includes("?")
        : ts.isTemplateExpression(url) && [url.head, ...url.templateSpans.map((s: any) => s.literal)].some((part: any) => part.text.includes("?")))
    const isGenericWithQuery = (entry: any): boolean => {
      const obj = this.objectLiteral(this.unwrap(entry))
      const provider = this.propValue(obj, "provider")
      return provider !== undefined && ts.isStringLiteralLike(provider) && provider.text === "generic" && urlHasQuery(this.propValue(obj, "url"))
    }
    if (this.publishEntries(root).some(isGenericWithQuery)) {
      this.advisories.push(FEED_QUERY_ADVISORY)
    }
  }

  // Advisory only. The same publish entries as ruleFeedQueryAdvisory, read like migrateConfig's isInsecureFeedEntry: only literal values (a
  // property the AST cannot read makes the entry unread, so a non-literal `accelerate` never reports an endpoint it may replace).
  private ruleInsecureFeedAdvisory(root: any): void {
    const ts = this.ts
    const isInsecure = (entry: any): boolean => {
      const obj = this.objectLiteral(this.unwrap(entry))
      if (obj == null) {
        return false
      }
      const fields: Record<string, string | boolean> = {}
      for (const name of ["provider", "url", "protocol", "host", "endpoint", "accelerate"]) {
        const value = this.propValue(obj, name)
        if (value === undefined) {
          continue
        }
        if (ts.isStringLiteralLike(value)) {
          fields[name] = value.text
        } else if (value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword) {
          fields[name] = value.kind === ts.SyntaxKind.TrueKeyword
        } else {
          return false
        }
      }
      return isInsecureFeedEntry(fields)
    }
    if (this.publishEntries(root).some(isInsecure)) {
      this.advisories.push(INSECURE_FEED_ADVISORY)
    }
  }

  // Mirrors migrateConfig, which walks the publish of the root and of each top-level section of the migrated config: a v26 `snap` is removed
  // when snapcraft is set (v26 ignored it), and otherwise moves into snapcraft with its publish on snapcraft itself, whatever its base.
  private publishEntries(root: any): any[] {
    const ts = this.ts
    const snapcraft = this.propValue(root, "snapcraft")
    const snapcraftSet = snapcraft !== undefined && snapcraft.kind !== ts.SyntaxKind.NullKeyword
    const sections: any[] = [root]
    for (const prop of root.properties) {
      const name = this.propName(prop)
      const section = name == null || name === "snap" ? null : this.objectLiteral(this.propValue(root, name))
      if (section != null) {
        sections.push(section)
      }
    }
    const snap = snapcraftSet ? null : this.objectLiteral(this.propValue(root, "snap"))
    if (snap != null) {
      sections.push(snap)
    }
    return sections.flatMap(section => {
      const publish = this.propValue(section, "publish")
      return publish === undefined ? [] : ts.isArrayLiteralExpression(publish) ? [...publish.elements] : [publish]
    })
  }

  // Advisory only. Mirrors migrateConfig, which reads the root and platform `fileOptions.files` after the flat keys moved into them: the
  // `fileOptions.files` of an object literal, else the flat `files` that ruleFileOptions moves there (a `fileOptions` the AST cannot read is skipped).
  private rulePdbFilesPatternsAdvisory(root: any): void {
    const ts = this.ts
    const patterns: Array<{ key: string; pattern: string }> = []
    const holders: Array<[string, any]> = [["", root], ...ALL_PLATFORM_KEYS.map((platform): [string, any] => [`${platform}.`, this.objectLiteral(this.propValue(root, platform))])]
    for (const [prefix, holder] of holders) {
      const fileOptions = this.propValue(holder, "fileOptions")
      if (holder == null || (fileOptions !== undefined && fileOptions.kind !== ts.SyntaxKind.NullKeyword && !ts.isObjectLiteralExpression(fileOptions))) {
        continue
      }
      const nested = this.objectLiteral(fileOptions) != null && this.getProp(fileOptions, "files") != null
      const files = nested ? this.propValue(fileOptions, "files") : this.propValue(holder, "files")
      for (const pattern of this.appFilesPatterns(files).filter(namesPdbFiles)) {
        patterns.push({ key: `${prefix}fileOptions.files`, pattern })
      }
    }
    if (patterns.length > 0) {
      this.advisories.push(pdbFilesPatternsAdvisory(patterns))
    }
  }

  /**
   * Mirrors migrateConfig's `appFilesPatterns`: the string literals of a `files` value (a pattern, a FileSet or a list of them) that apply to
   * the app directory, from the strings and the `filter` of a FileSet without `from` or with from "."; what the AST cannot read is skipped.
   */
  private appFilesPatterns(files: any): string[] {
    const ts = this.ts
    const elements = (node: any): any[] => (node === undefined ? [] : ts.isArrayLiteralExpression(node) ? node.elements.map((el: any) => this.unwrap(el)) : [node])
    const result: string[] = []
    for (const entry of elements(files)) {
      if (ts.isStringLiteralLike(entry)) {
        result.push(entry.text)
        continue
      }
      if (!ts.isObjectLiteralExpression(entry)) {
        continue
      }
      const from = this.propValue(entry, "from")
      if (from === undefined || from.kind === ts.SyntaxKind.NullKeyword || (ts.isStringLiteralLike(from) && isAppDirFrom(from.text))) {
        result.push(
          ...elements(this.propValue(entry, "filter"))
            .filter((it: any) => ts.isStringLiteralLike(it))
            .map((it: any) => it.text)
        )
      }
    }
    return result
  }

  // Advisory only: forceCodeSigning is literally true at the root or in a platform section (a non-literal value is not read). mas and masDev
  // apply theirs to the Mac App Store targets.
  private ruleForceCodeSigningAdvisory(root: any): void {
    const isTrue = (holder: any) => this.propValue(holder, "forceCodeSigning")?.kind === this.ts.SyntaxKind.TrueKeyword
    if (isTrue(root) || ["mac", "mas", "masDev", "win", "linux"].some(platform => isTrue(this.objectLiteral(this.propValue(root, platform))))) {
      this.advisories.push(FORCE_CODE_SIGNING_ADVISORY)
    }
  }

  // Advisory only. Mirrors migrateConfig: mac.notarize is literally true (a non-literal value is not read).
  private ruleMacNotarizeTrueAdvisory(root: any): void {
    if (this.propValue(this.objectLiteral(this.propValue(root, "mac")), "notarize")?.kind === this.ts.SyntaxKind.TrueKeyword) {
      this.advisories.push(MAC_NOTARIZE_TRUE_ADVISORY)
    }
  }

  private ruleToolsets(root: any): void {
    const ts = this.ts
    const toolsets = this.getObjectProp(root, "toolsets")
    if (toolsets == null) {
      return
    }
    for (const prop of toolsets.properties) {
      const name = this.propName(prop)
      // Mirrors migrateConfig: removed whatever its value, also null (without the null note below).
      if (name === "linuxToolsMac") {
        this.removeProp(prop)
        this.changes.push({ key: "toolsets.linuxToolsMac", description: LINUX_TOOLS_MAC_REMOVED })
        this.advisories.push(LINUX_TOOLS_MAC_ADVISORY)
        continue
      }
      // toolsets.executables is not a bundle, and null is valid for it (the default locations)
      if (name == null || name === "executables" || !ts.isPropertyAssignment(prop)) {
        continue
      }
      const value = this.unwrap(prop.initializer)
      if (value.kind === ts.SyntaxKind.NullKeyword) {
        this.removeProp(prop)
        this.changes.push({ key: `toolsets.${name}`, description: toolsetNullRemovedDescription(name) })
      } else if (name === "appimage" && ts.isStringLiteral(value)) {
        const retired = RETIRED_APPIMAGE_PINS.get(value.text)
        if (retired != null) {
          this.replaceValue(prop.initializer, JSON.stringify(retired.replacement))
          this.changes.push({ key: "toolsets.appimage", description: retiredAppImagePinDescription(value.text, retired) })
        }
      }
    }
  }

  /** Mirrors migrateConfig's detectTarget: `<platform>.target` or the root target selects one of `names`. */
  private detectTarget(root: any, platform: "win" | "linux", names: ReadonlyArray<string>): boolean {
    const platformTarget = this.propValue(this.objectLiteral(this.propValue(root, platform)), "target")
    return this.hasTargetIn(platformTarget, names) || this.hasTargetIn(this.propValue(root, "target"), names)
  }

  /** Mirrors migrateConfig's hasTarget: a target name (with an optional ":<arch>" suffix, any case), a `{ target }` object, or an array of either. */
  private hasTargetIn(value: any, names: ReadonlyArray<string>): boolean {
    const ts = this.ts
    if (value === undefined) {
      return false
    }
    // A non-literal name (identifier, template with substitutions, …) is not read.
    if (ts.isStringLiteralLike(value)) {
      return names.includes(normalizeTargetName(value.text))
    }
    if (ts.isArrayLiteralExpression(value)) {
      return value.elements.some((el: any) => this.hasTargetIn(this.unwrap(el), names))
    }
    return this.hasTargetIn(this.propValue(this.objectLiteral(value), "target"), names)
  }

  private ruleRemoveKeys(obj: any, keys: string[], description: string | ((key: string) => string)): void {
    for (const key of keys) {
      const prop = this.getProp(obj, key)
      if (prop != null) {
        this.removeProp(prop)
        this.changes.push({ key, description: typeof description === "function" ? description(key) : description })
      }
    }
  }

  // linux.syncDesktopName was removed in v27 (desktop-name syncing is now always on). Remove the key;
  // warn unless it was literally true (a value the AST cannot read may be false): v27 always syncs the installed .desktop filename, which false turned off.
  private ruleSyncDesktopName(root: any): void {
    const ts = this.ts
    const linux = this.getObjectProp(root, "linux")
    if (linux == null) {
      return
    }
    const prop = this.getProp(linux, "syncDesktopName")
    if (prop == null) {
      return
    }
    if (this.memberValue(prop)?.kind !== ts.SyntaxKind.TrueKeyword) {
      this.warnings.push(
        "linux.syncDesktopName: false disabled desktop-name syncing in v26. In v27 the installed .desktop filename is always derived from `desktopName` " +
          "(falling back to executableName). If you relied on the old filename, set `desktopName` explicitly to control it."
      )
    }
    this.removeProp(prop)
    this.changes.push({
      key: "linux.syncDesktopName",
      description: "removed linux.syncDesktopName (the installed .desktop filename is always synced from desktopName in v27)",
    })
  }

  private ruleNativeModules(root: any): void {
    const present = ["buildDependenciesFromSource", "nodeGypRebuild", "npmRebuild", "nativeRebuilder", "npmSkipBuildFromSource"].filter(key => this.getProp(root, key) != null)
    if (present.length === 0) {
      return
    }
    const state = this.childState(root, "nativeModules")
    if (state === "null" || state === "unreadable") {
      this.warnings.push(
        `nativeModules is not an object literal, or a spread or computed key may set its options, so [${present.join(", ")}] were left in place; move them into nativeModules by hand ` +
          "(nativeRebuilder becomes rebuildMode, and npmSkipBuildFromSource becomes buildDependenciesFromSource with the value inverted). " +
          "See https://www.electron.build/docs/migration/v27-config-changes#native-module-options-nativemodules"
      )
      return
    }

    const sources: { prop: any; renameTo?: string }[] = []
    const extraEntries: string[] = []

    for (const key of ["buildDependenciesFromSource", "nodeGypRebuild", "npmRebuild"]) {
      const prop = this.getProp(root, key)
      if (prop != null) {
        sources.push({ prop })
        this.changes.push({ key, description: `moved ${key} → nativeModules.${key}` })
      }
    }

    const nativeRebuilder = this.getProp(root, "nativeRebuilder")
    if (nativeRebuilder != null) {
      if (this.stringLiteralValue(nativeRebuilder) === "legacy") {
        // v27 dropped the app-builder binary rebuilder; rebuildMode only selects @electron/rebuild's mode.
        this.removeProp(nativeRebuilder)
        this.warnings.push(
          'nativeRebuilder: "legacy" (the app-builder binary rebuilder) was removed in v27 — native modules are always rebuilt with @electron/rebuild. ' +
            'The value was dropped, so the default nativeModules.rebuildMode ("sequential") applies.'
        )
      } else {
        sources.push({ prop: nativeRebuilder, renameTo: "rebuildMode" })
      }
      this.changes.push({ key: "nativeRebuilder", description: "renamed nativeRebuilder → nativeModules.rebuildMode" })
    }

    const npmSkip = this.getProp(root, "npmSkipBuildFromSource")
    const npmSkipValue = npmSkip == null ? null : this.memberValue(npmSkip)
    if (npmSkipValue != null) {
      const hasBds = this.getProp(root, "buildDependenciesFromSource") != null
      if (!hasBds) {
        // a shorthand is negated as its variable
        extraEntries.push(`buildDependenciesFromSource: ${this.negate(this.ts.isPropertyAssignment(npmSkip) ? npmSkip.initializer : npmSkipValue)}`)
      }
      this.removeProp(npmSkip)
      this.changes.push({ key: "npmSkipBuildFromSource", description: "renamed npmSkipBuildFromSource → buildDependenciesFromSource (then grouped under nativeModules)" })
    }

    if (sources.length === 0 && extraEntries.length === 0) {
      return
    }
    this.moveInto(root, "nativeModules", sources, extraEntries)
  }

  /**
   * Moves the root-level asar options into `asar`, or removes them where `asar` is false. They applied to every platform in v26, so they move
   * only when each platform that may set its own asar, which replaces the root one in v27, can take a copy of them (rulePlatformAsar adds it):
   * a platform section that is not an object literal, or in which a spread or computed key may set asar, keeps them in place.
   * Returns whether they were moved or removed.
   */
  private ruleAsar(root: any): boolean {
    const ts = this.ts
    const asarProp = this.getProp(root, "asar")
    const asarVal = asarProp != null && ts.isPropertyAssignment(asarProp) ? this.unwrap(asarProp.initializer) : null
    const asarIsFalse = asarVal != null && asarVal.kind === ts.SyntaxKind.FalseKeyword
    const asarIsTrue = asarVal != null && asarVal.kind === ts.SyntaxKind.TrueKeyword
    const asarIsObject = asarVal != null && ts.isObjectLiteralExpression(asarVal)
    const moved = this.rootAsarOptions(root)
    const link = "See https://www.electron.build/docs/migration/v27-config-changes#asar-options-asar"
    const movedKeys = moved.map(it => it.key).join(", ")
    // the platforms that may set their own asar and cannot take a copy of the root-level options (rulePlatformAsar warns for each object
    // literal among them that has an asarUnpack or sets its own asar)
    const uncopied: Array<{ name: string; reason: string }> = []
    for (const name of moved.length === 0 ? [] : ASAR_PLATFORM_KEYS) {
      const section = this.propValue(root, name)
      if (section === undefined || this.isNullish(section)) {
        continue
      }
      const own = ts.isObjectLiteralExpression(section) ? this.propValue(section, "asar") : undefined
      if (!ts.isObjectLiteralExpression(section)) {
        uncopied.push({ name, reason: `${name} is not an object literal and may set its own asar` })
      } else if (own !== undefined && this.isSpreadOrComputed(own)) {
        uncopied.push({ name, reason: `a spread or computed key may set ${name}.asar` })
      } else if (own !== undefined && !this.isNullish(own) && own.kind !== ts.SyntaxKind.FalseKeyword && this.rootAsarCopy(root, section) == null) {
        uncopied.push({ name, reason: `migrate-schema cannot copy them into ${name}.asar` })
      }
    }
    const keptForUncopied =
      `[${movedKeys}] were left in place: they applied to ${uncopied.map(it => it.name).join(", ")} in v26, a platform-level asar replaces the root one ` +
      `in v27, and ${uncopied.map(it => it.reason).join(", and ")}; move them by hand. ${link}`

    if (asarIsFalse) {
      const flatKeys = ["asar-unpack", "asar-unpack-dir", "asarUnpack", "disableSanityCheckAsar", "disableAsarIntegrity"].filter(k => this.getProp(root, k) != null)
      if (flatKeys.length === 0) {
        return false
      }
      if (uncopied.length > 0) {
        this.warnings.push(keptForUncopied)
        return false
      }
      for (const key of flatKeys) {
        this.removeProp(this.getProp(root, key))
        this.changes.push({ key, description: `removed ${key} (no effect with asar: false)` })
      }
      return true
    }

    if (moved.length === 0 && !asarIsTrue) {
      return false
    }

    // Read before anything is removed: what cannot be read is left in place, and the build reports it.
    const asarIsNullish = asarVal != null && this.isNullish(asarVal)
    if (asarProp != null && !asarIsTrue && !asarIsNullish && !(asarIsObject && !this.hasSpreadOrComputed(asarVal))) {
      // a shorthand, a value that is not a literal (e.g. a condition), or an object a spread or computed key may add to
      this.warnings.push(
        `asar is not a literal, or a spread or computed key may set its options, so [${movedKeys}] were left in place; ` +
          `move them into asar (unpack, disableSanityCheck, disableIntegrity) by hand. ${link}`
      )
      return false
    }
    // migrateConfig merges the unpack patterns into one list, after the ones asar.unpack already has
    const existingUnpack = asarIsObject ? this.getProp(asarVal, "unpack") : null
    const movedUnpack = moved.filter(it => it.target === "unpack").map(it => it.prop)
    const unpackValues = movedUnpack.length === 0 ? [] : [existingUnpack, ...movedUnpack].filter(it => it != null).map(it => this.memberValue(it))
    if (moved.some(it => this.memberValue(it.prop) == null)) {
      this.warnings.push(`[${movedKeys}] were left in place: migrate-schema does not move a method or accessor into asar; move them into asar by hand. ${link}`)
      return false
    }
    if (unpackValues.length > 1 && !unpackValues.every(it => this.isUnpackLiteral(it))) {
      this.warnings.push(
        `[${movedKeys}] were left in place: the unpack patterns of ${existingUnpack == null ? "" : "asar.unpack and "}these keys are not all string or array literals, ` +
          `so they cannot be merged into asar.unpack; move them into asar by hand. ${link}`
      )
      return false
    }
    if (uncopied.length > 0) {
      this.warnings.push(keptForUncopied)
      return false
    }

    for (const it of moved) {
      this.removeProp(it.prop)
      this.changes.push({ key: it.key, description: it.description })
    }
    const buildEntries = (childIndent: string): Array<{ key: string; entry: string }> => {
      const out: Array<{ key: string; entry: string }> = []
      if (unpackValues.length === 1) {
        out.push({ key: "unpack", entry: `unpack: ${this.memberValueText(movedUnpack[0], childIndent)}` })
      } else if (unpackValues.length > 1) {
        out.push({ key: "unpack", entry: `unpack: ${this.mergeArrays(unpackValues)}` })
      }
      for (const it of moved.filter(it => it.target !== "unpack")) {
        out.push({ key: it.target, entry: `${it.target}: ${this.memberValueText(it.prop, childIndent)}` })
      }
      return out
    }

    if (asarIsObject) {
      // a key asar already has takes the moved value (for unpack, the merged list), as in migrateConfig
      const inserted: string[] = []
      for (const { key, entry } of buildEntries(this.propIndentFor(asarVal))) {
        const existing = this.getProp(asarVal, key)
        if (existing == null) {
          inserted.push(entry)
        } else {
          this.replaceRange(this.start(existing), existing.end, entry)
        }
      }
      this.insertIntoObject(asarVal, inserted)
      return true
    }

    if (asarIsTrue || asarIsNullish) {
      // an `asar: null` / `undefined` is replaced by the object, as migrateConfig does
      const braceIndent = this.lineIndentAt(this.start(asarProp.initializer))
      const entries = buildEntries(braceIndent + this.indentUnit)
      if (entries.length === 0) {
        this.removeProp(asarProp)
        this.changes.push({ key: "asar", description: "removed redundant asar: true (asar is enabled by default; the explicit `true` is not needed)", validInV27: true })
      } else {
        this.replaceValue(
          asarProp.initializer,
          this.objectLiteralTextAt(
            entries.map(it => it.entry),
            braceIndent
          )
        )
        if (asarIsTrue) {
          this.changes.push({ key: "asar", description: `replaced asar: true with an asar object carrying ${entries.map(it => it.key).join(", ")}` })
        }
      }
      return true
    }

    // No asar prop yet — create one on root.
    this.createChild(
      root,
      "asar",
      buildEntries(this.propIndentFor(root) + this.indentUnit).map(it => it.entry)
    )
    return true
  }

  /** The root-level asar options, in the order migrateConfig merges the unpack patterns: asarUnpack, asar-unpack, asar-unpack-dir, then asar.unpackDir. */
  private rootAsarOptions(root: any): Array<{ key: string; target: string; description: string; prop: any }> {
    const ts = this.ts
    const options = [
      { key: "asarUnpack", target: "unpack", description: "moved asarUnpack → asar.unpack" },
      { key: "asar-unpack", target: "unpack", description: "renamed asar-unpack → asar.unpack" },
      { key: "asar-unpack-dir", target: "unpack", description: "renamed asar-unpack-dir → asar.unpack" },
      { key: "disableSanityCheckAsar", target: "disableSanityCheck", description: "moved disableSanityCheckAsar → asar.disableSanityCheck" },
      { key: "disableAsarIntegrity", target: "disableIntegrity", description: "moved disableAsarIntegrity → asar.disableIntegrity" },
    ]
      .map(it => ({ ...it, prop: this.getProp(root, it.key) }))
      .filter(it => it.prop != null)
    const asarProp = this.getProp(root, "asar")
    const asarVal = asarProp != null && ts.isPropertyAssignment(asarProp) ? this.unwrap(asarProp.initializer) : null
    const nestedUnpackDir = asarVal != null && ts.isObjectLiteralExpression(asarVal) ? this.getProp(asarVal, "unpackDir") : null
    if (nestedUnpackDir != null) {
      options.push({ key: "asar.unpackDir", target: "unpack", description: "moved asar.unpackDir → asar.unpack", prop: nestedUnpackDir })
    }
    return options
  }

  /**
   * The asar entries that a copy of the root-level asar options adds to `platform`, whose own asar replaces the root one in v27, as
   * migrateConfig folds them: unpack lists the root patterns, then those of its asar and its asarUnpack, and the root disableSanityCheckAsar /
   * disableAsarIntegrity are copied where its asar does not set them. Null when its asar is not `true` or an object literal that no spread or
   * computed key may add to, or when the patterns to merge are not all string or array literals.
   */
  private rootAsarCopy(root: any, platform: any): Array<{ key: string; entry: string }> | null {
    const ts = this.ts
    const asarProp = this.getProp(platform, "asar")
    const own = asarProp != null && ts.isPropertyAssignment(asarProp) ? this.unwrap(asarProp.initializer) : null
    const ownIsObject = own != null && ts.isObjectLiteralExpression(own)
    if (own == null || !(own.kind === ts.SyntaxKind.TrueKeyword || (ownIsObject && !this.hasSpreadOrComputed(own)))) {
      return null
    }
    const options = this.rootAsarOptions(root)
    const unpackProp = this.getProp(platform, "asarUnpack")
    const rootUnpack = options.filter(it => it.target === "unpack").map(it => it.prop)
    const unpack = rootUnpack.length === 0 && unpackProp == null ? [] : [...rootUnpack, ownIsObject ? this.getProp(own, "unpack") : null, unpackProp].filter(it => it != null)
    const indent = ownIsObject ? this.propIndentFor(own) : this.lineIndentAt(this.start(asarProp.initializer)) + this.indentUnit
    const entries: Array<{ key: string; entry: string }> = []
    if (unpack.length === 1) {
      entries.push({ key: "unpack", entry: this.entryText(unpack[0], indent, "unpack") })
    } else if (unpack.length > 1) {
      const values = unpack.map(it => this.memberValue(it))
      if (!values.every(it => this.isUnpackLiteral(it))) {
        return null
      }
      entries.push({ key: "unpack", entry: `unpack: ${this.mergeArrays(values)}` })
    }
    for (const it of options.filter(it => it.target !== "unpack" && !(ownIsObject && this.getProp(own, it.target) != null))) {
      entries.push({ key: it.target, entry: this.entryText(it.prop, indent, it.target) })
    }
    return entries
  }

  /** Whether `value` holds unpack patterns that mergeArrays can merge: a string or array literal, or a template. */
  private isUnpackLiteral(value: any): boolean {
    const ts = this.ts
    return value != null && (ts.isArrayLiteralExpression(value) || ts.isStringLiteralLike(value) || ts.isTemplateExpression(value))
  }

  /**
   * Platform-level `asarUnpack` → `<platform>.asar.unpack`. A platform-level `asar` replaces the root one in v27, so a platform that sets its
   * own gets a copy of the root-level asar options, which applied to it in v26, when ruleAsar moved them (`rootAsarMoved`). A platform without
   * one that has an asarUnpack next to root-level asar options, a platform asarUnpack next to the options of a root asar object, which
   * migrate-schema cannot tell from root-level ones moved there, and one in a platform whose asar a spread or computed key may set are left
   * to the user, with a warning.
   */
  private rulePlatformAsar(root: any, platform: any, name: string, rootAsarMoved: boolean): void {
    const ts = this.ts
    const unpackProp = this.getProp(platform, "asarUnpack")
    const asarProp = this.getProp(platform, "asar")
    const asarVal = asarProp != null && ts.isPropertyAssignment(asarProp) ? this.unwrap(asarProp.initializer) : null
    const rootAsarProp = this.getProp(root, "asar")
    const rootAsarVal = rootAsarProp != null && ts.isPropertyAssignment(rootAsarProp) ? this.unwrap(rootAsarProp.initializer) : null
    const rootHasFlat = this.rootAsarOptions(root).length > 0
    const ownIsNull = asarVal == null || this.isNullish(asarVal)

    const manual = (why: string) =>
      this.warnings.push(
        `${name}.asar: ${why} In v27 a platform-level asar replaces the root one, so copy the root asar options into ${name}.asar` +
          (unpackProp != null ? ` and move ${name}.asarUnpack there manually.` : " manually.") +
          " See https://www.electron.build/docs/migration/v27-config-changes#asar-options-asar"
      )
    // Shorthand / non-literal values cannot be reasoned about statically.
    const ownIsShorthand = asarProp != null && !ts.isPropertyAssignment(asarProp)
    if (ownIsShorthand || (rootAsarProp != null && !ts.isPropertyAssignment(rootAsarProp))) {
      if (unpackProp != null || (ownIsShorthand && rootHasFlat)) {
        manual("the platform or root asar value is not a literal.")
      }
      return
    }
    // a spread or computed key after its asar (anywhere when it has none) may set it; ruleAsar keeps the root-level options for this platform
    const unread = this.propValue(platform, "asar")
    if (unread !== undefined && this.isSpreadOrComputed(unread)) {
      if (unpackProp != null) {
        manual(`a spread or computed key in ${name} may set it.`)
      }
      return
    }

    if (ownIsNull) {
      if (unpackProp == null) {
        return
      }
      if (rootAsarVal != null && rootAsarVal.kind === ts.SyntaxKind.FalseKeyword) {
        this.removeProp(unpackProp)
        this.changes.push({ key: `${name}.asarUnpack`, description: `removed ${name}.asarUnpack (no effect with asar: false)` })
        return
      }
      const rootAsarIsTrivial =
        rootAsarVal == null ||
        rootAsarVal.kind === ts.SyntaxKind.TrueKeyword ||
        this.isNullish(rootAsarVal) ||
        (ts.isObjectLiteralExpression(rootAsarVal) && rootAsarVal.properties.length === 0)
      if (rootHasFlat || !rootAsarIsTrivial) {
        manual(`${name}.asarUnpack is set alongside root-level asar options.`)
        return
      }
      // a null asar is replaced by the object moveInto creates
      this.moveInto(platform, "asar", [{ prop: unpackProp, renameTo: "unpack" }], [], /* treatNullAsAbsent */ true)
      this.changes.push({ key: `${name}.asarUnpack`, description: `moved ${name}.asarUnpack → ${name}.asar.unpack` })
      return
    }

    if (asarVal.kind === ts.SyntaxKind.FalseKeyword) {
      if (unpackProp != null) {
        this.removeProp(unpackProp)
        this.changes.push({ key: `${name}.asarUnpack`, description: `removed ${name}.asarUnpack (no effect with ${name}.asar: false)` })
      }
      return
    }

    // `asar: true` or an object literal
    const copy = rootHasFlat && rootAsarMoved ? this.rootAsarCopy(root, platform) : null
    if (copy != null) {
      if (copy.length === 0) {
        // its asar already sets the options, and there are no unpack patterns to merge
        return
      }
      if (asarVal.kind === ts.SyntaxKind.TrueKeyword) {
        this.replaceValue(
          asarProp.initializer,
          this.objectLiteralTextAt(
            copy.map(it => it.entry),
            this.lineIndentAt(this.start(asarProp.initializer))
          )
        )
      } else {
        // the asar.unpack it already has is merged into the copy
        const inserted: string[] = []
        for (const { key, entry } of copy) {
          const existing = this.getProp(asarVal, key)
          if (existing == null) {
            inserted.push(entry)
          } else {
            this.replaceRange(this.start(existing), existing.end, entry)
          }
        }
        this.insertIntoObject(asarVal, inserted)
      }
      this.removeProp(unpackProp)
      this.changes.push({
        key: unpackProp != null ? `${name}.asarUnpack` : `${name}.asar`,
        description: `folded ${copy.map(it => `asar.${it.key}`).join(", ")} into ${name}.asar (a platform-level asar replaces the root one in v27, so the v26 root-level values are copied)`,
      })
      return
    }
    if (rootHasFlat) {
      manual("root-level asarUnpack / disableSanityCheckAsar / disableAsarIntegrity applied to this platform in v26.")
      return
    }
    if (unpackProp == null) {
      return
    }
    // A root asar that sets unpack, disableSanityCheck or disableIntegrity may hold root-level options moved there, which applied to this
    // platform in v26, or ones set for v27, which do not apply to it; one that is not an object literal, or that a spread may add to, may too.
    const rootAsarMayHoldOptions =
      rootAsarVal != null &&
      !this.isNullish(rootAsarVal) &&
      rootAsarVal.kind !== ts.SyntaxKind.TrueKeyword &&
      rootAsarVal.kind !== ts.SyntaxKind.FalseKeyword &&
      !(
        ts.isObjectLiteralExpression(rootAsarVal) &&
        !this.hasSpreadOrComputed(rootAsarVal) &&
        ["unpack", "disableSanityCheck", "disableIntegrity"].every(key => this.getProp(rootAsarVal, key) == null)
      )
    if (rootAsarMayHoldOptions) {
      manual(`${name}.asarUnpack is set alongside root-level asar options.`)
      return
    }
    if (asarVal.kind === ts.SyntaxKind.TrueKeyword) {
      const braceIndent = this.lineIndentAt(this.start(asarProp.initializer))
      this.replaceValue(asarProp.initializer, this.objectLiteralTextAt([this.entryText(unpackProp, braceIndent + this.indentUnit, "unpack")], braceIndent))
      this.removeProp(unpackProp)
    } else if (
      !(ts.isObjectLiteralExpression(asarVal) && this.getProp(asarVal, "unpack") == null && this.moveInto(platform, "asar", [{ prop: unpackProp, renameTo: "unpack" }], []))
    ) {
      manual(`${name}.asar is not a plain object literal, or already sets unpack.`)
      return
    }
    this.changes.push({ key: `${name}.asarUnpack`, description: `moved ${name}.asarUnpack → ${name}.asar.unpack` })
  }

  private ruleAppImageSystemIntegration(root: any): void {
    const appImage = this.getObjectProp(root, "appImage")
    if (appImage == null) {
      return
    }
    const si = this.getProp(appImage, "systemIntegration")
    if (si == null) {
      return
    }
    const appImageProp = this.getProp(root, "appImage")
    if (appImage.properties.length === 1) {
      this.removeProp(appImageProp)
    } else {
      this.removeProp(si)
    }
    this.changes.push({ key: "appImage.systemIntegration", description: "removed appImage.systemIntegration (handled automatically by AppImageLauncher in v27)" })
  }

  private rulePublish(parent: any, key: string, prefix = ""): void {
    const ts = this.ts
    const prop = this.getProp(parent, key)
    if (prop == null) {
      return
    }
    const value = this.memberValue(prop)
    const entries: any[] = value != null && ts.isArrayLiteralExpression(value) ? value.elements : [value]
    // a provider name, null, or an entry the AST can read; anything else may be a GitHub entry with vPrefixedTagName
    if (
      entries.some(
        entry => entry == null || !(ts.isObjectLiteralExpression(this.unwrap(entry)) || ts.isStringLiteralLike(this.unwrap(entry)) || this.isNullish(this.unwrap(entry)))
      )
    ) {
      this.warnings.push(
        `${prefix}${key} is not an object or array literal, or has an entry that is not one, so migrate-schema cannot read it; if a GitHub entry there sets vPrefixedTagName, ` +
          'replace it with tagNamePrefix by hand ("v", or "" for vPrefixedTagName: false). See https://www.electron.build/docs/migration/v27-config-changes#githuboptions-gitlaboptions-vprefixedtagname'
      )
    }
    let changed = false
    for (const entry of entries) {
      const obj = entry == null ? null : this.unwrap(entry)
      if (obj == null || !ts.isObjectLiteralExpression(obj)) {
        continue
      }
      const provider = this.stringLiteralValue(this.getProp(obj, "provider"))
      // GitLab keeps vPrefixedTagName in v27 (no tagNamePrefix equivalent) — leave it untouched.
      if (provider !== "github") {
        continue
      }
      const vPrefixed = this.getProp(obj, "vPrefixedTagName")
      const vPrefixedValue = vPrefixed == null ? null : this.memberValue(vPrefixed)
      const tagNamePrefix = this.getProp(obj, "tagNamePrefix")
      const prefixText = this.stringLiteralValue(tagNamePrefix)
      if (vPrefixedValue != null) {
        // v26 githubTagPrefix(): a non-empty tagNamePrefix won; otherwise vPrefixedTagName (default true) chose "v" or "". A value that is not a
        // literal gets the same rule as an expression, which matches v26 for every boolean, null and undefined value.
        const isBoolean = vPrefixedValue.kind === ts.SyntaxKind.TrueKeyword || vPrefixedValue.kind === ts.SyntaxKind.FalseKeyword
        const vPrefix = isBoolean
          ? vPrefixedValue.kind === ts.SyntaxKind.FalseKeyword
            ? '""'
            : '"v"'
          : `(${this.memberValueText(vPrefixed, this.lineIndentAt(this.start(vPrefixed)))}) === false ? "" : "v"`
        const prefixValue = tagNamePrefix == null ? null : this.memberValue(tagNamePrefix)
        if (tagNamePrefix == null) {
          this.replaceRange(this.start(vPrefixed), vPrefixed.end, `tagNamePrefix: ${vPrefix}`)
        } else {
          if (prefixText === "" || (prefixValue != null && this.isNullish(prefixValue))) {
            this.replaceValue(tagNamePrefix.initializer, vPrefix)
          } else if (prefixValue != null && !ts.isStringLiteralLike(prefixValue)) {
            // a prefix the AST cannot read may be empty, which v26 replaced with the vPrefixedTagName choice
            const prefix = this.memberValueText(tagNamePrefix, this.lineIndentAt(this.start(tagNamePrefix)))
            this.replaceRange(this.start(tagNamePrefix), tagNamePrefix.end, `tagNamePrefix: (${prefix}) || ${isBoolean ? vPrefix : `(${vPrefix})`}`)
          }
          this.removeProp(vPrefixed)
        }
        changed = true
      } else if (prefixText === "") {
        // v26 ignored an empty tagNamePrefix and tagged "v1.2.3"; v27 tags "1.2.3". It is left as it is, as migrateConfig leaves it.
        this.adviseEmptyTagNamePrefix()
      }
    }
    if (changed) {
      this.changes.push({
        key: `${prefix}${key}[].vPrefixedTagName`,
        description: "replaced vPrefixedTagName with tagNamePrefix on GitHub publish entries",
      })
    }
  }

  // Advisory only, given once, as migrateConfig gives it.
  private adviseEmptyTagNamePrefix(): void {
    if (!this.advisories.includes(GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY)) {
      this.advisories.push(GITHUB_EMPTY_TAG_NAME_PREFIX_ADVISORY)
    }
  }

  private ruleSnap(root: any): void {
    const ts = this.ts
    const snapProp = this.getProp(root, "snap")
    if (snapProp == null) {
      return
    }
    const link = "See https://www.electron.build/docs/migration/v27-config-changes#snap-snapcraft"
    const snap = this.memberValue(snapProp)

    // v26 built from snapcraft and ignored snap whenever snapcraft was set; a null snapcraft did not count
    const snapcraftProp = this.getProp(root, "snapcraft")
    const snapcraft = snapcraftProp == null ? null : this.memberValue(snapcraftProp)
    if (snapcraftProp != null && !(snapcraft != null && this.isNullish(snapcraft))) {
      if (snapcraft == null || !this.isLiteral(snapcraft)) {
        this.warnings.push(
          `snap was not migrated: snapcraft is set to a value migrate-schema cannot read, and v26 ignored snap whenever snapcraft was set. Remove snap, or move its options into snapcraft. ${link}`
        )
        return
      }
      this.removeProp(snapProp)
      this.changes.push({ key: "snap", description: "removed snap (snapcraft is set: v26 used snapcraft and ignored snap)" })
      const keys = snap != null && ts.isObjectLiteralExpression(snap) ? snap.properties.map((p: any) => this.propName(p)).filter((key: any) => key != null) : []
      if (keys.length > 0) {
        this.warnings.push(`snap was removed without merging [${keys.join(", ")}] into snapcraft: v26 used snapcraft and ignored snap when both were set. ${link}`)
      }
      return
    }

    // A literal that is not an object (null, a string, …) is removed, as migrateConfig does; a value the AST cannot read may hold the options.
    if (
      snap != null &&
      !ts.isObjectLiteralExpression(snap) &&
      !ts.isArrayLiteralExpression(snap) &&
      (this.isLiteral(snap) || this.isNullish(snap) || ts.isTemplateExpression(snap))
    ) {
      this.removeProp(snapProp)
      this.changes.push({ key: "snap", description: "removed empty snap config (use snapcraft in v27)" })
      return
    }
    if (snap == null || !ts.isObjectLiteralExpression(snap) || this.hasSpreadOrComputed(snap)) {
      this.warnings.push(
        `snap is not an object literal, or a spread or computed key may set its options, so it was left in place; move it to snapcraft: { base: "<base>", <base>: { … } } by hand. ${link}`
      )
      return
    }
    const baseProp = this.getProp(snap, "base")
    const baseValue = baseProp == null ? null : this.memberValue(baseProp)
    if (baseProp != null && !(baseValue != null && (ts.isStringLiteral(baseValue) || this.isNullish(baseValue)))) {
      this.warnings.push(`snap.base is not a string literal, so snap was left in place; move it to snapcraft: { base, <base>: { … } } by hand. ${link}`)
      return
    }

    // snap's properties are re-emitted below, so rulePublish skipped snap: the edits it makes in snap.publish are applied to the text that moves
    const snapPublish = this.getProp(snap, "publish")
    const editCount = this.edits.length
    this.rulePublish(snap, "publish", "snap.")
    const publishEdits = this.edits.splice(editCount)
    const movedEntryText = (prop: any, targetIndent: string): string =>
      prop === snapPublish && publishEdits.length > 0
        ? this.reindent(this.applyEdits(publishEdits, this.start(prop), prop.end), this.lineIndentAt(this.start(prop)), targetIndent)
        : this.entryText(prop, targetIndent)

    let base = baseValue != null && ts.isStringLiteral(baseValue) ? baseValue.text : undefined
    const restProps = snap.properties.filter((p: any) => p !== baseProp)
    const childIndent = this.propIndentFor(root) + this.indentUnit
    const moveToSnapcraft = (entries: string[]) => {
      this.removeProp(snapProp)
      // a null snapcraft is replaced
      this.removeProp(snapcraftProp)
      this.createChild(root, "snapcraft", entries)
    }

    if (base === "custom") {
      moveToSnapcraft(['base: "custom"', ...restProps.map((p: any) => movedEntryText(p, childIndent))])
      this.changes.push({ key: "snap", description: "moved snap (base: custom) → snapcraft verbatim" })
      return
    }

    let assumed = false
    if (base == null || !SNAP_BASES.has(base)) {
      if (base != null) {
        this.warnings.push(`snap config had an unrecognized base "${base}"; assumed "core20". Verify the snapcraft.base value (core18/core20/core22/core24/custom).`)
      } else {
        this.warnings.push('snap config had no "base"; assumed "core20" for snapcraft. Verify and adjust the base if needed (core18/core20/core22/core24).')
      }
      base = "core20"
      assumed = true
    }

    // the snap target reads artifactName and publish on snapcraft itself, not under the base key (v26 read them on snap)
    const snapcraftLevel = ["artifactName", "publish"].filter(key => this.getProp(snap, key) != null)
    let nestedProps = restProps.filter((p: any) => !snapcraftLevel.includes(this.propName(p) ?? ""))
    if (base === "core24") {
      const unsupported = (SNAP_CORE24_UNSUPPORTED as readonly string[]).filter(k => this.getProp(snap, k) != null)
      nestedProps = nestedProps.filter((p: any) => !unsupported.includes(this.propName(p) ?? ""))
      if (unsupported.length > 0) {
        this.warnings.push(
          `snap config set [${unsupported.join(", ")}], which the v27 snapcraft.core24 options do not support (core24 builds with the snapcraft CLI directly); they were dropped.`
        )
      }
    }

    const baseChildIndent = childIndent + this.indentUnit
    const nestedEntries = nestedProps.map((p: any) => this.entryText(p, baseChildIndent))
    const nestedObject = nestedEntries.length > 0 ? this.objectLiteralTextAt(nestedEntries, childIndent) : "{}"
    moveToSnapcraft([`base: "${base}"`, ...snapcraftLevel.map(key => movedEntryText(this.getProp(snap, key), childIndent)), `${base}: ${nestedObject}`])
    this.changes.push({
      key: "snap",
      description:
        `moved snap → snapcraft.${base}${assumed ? " (base defaulted to core20)" : ""}` +
        (snapcraftLevel.length > 0 ? `; ${snapcraftLevel.map(key => `${key} → snapcraft.${key}`).join(", ")}` : ""),
    })
  }

  private ruleHelperBundleId(root: any): void {
    const prop = this.getProp(root, "helper-bundle-id")
    if (prop == null || !this.ts.isPropertyAssignment(prop)) {
      return
    }
    const mac = this.getObjectProp(root, "mac")
    if (mac != null && this.getProp(mac, "helperBundleId") != null) {
      this.removeProp(prop)
      this.changes.push({ key: "helper-bundle-id", description: "moved helper-bundle-id → mac.helperBundleId" })
      return
    }
    const ok = this.moveInto(root, "mac", [{ prop, renameTo: "helperBundleId" }], [])
    if (ok) {
      this.changes.push({ key: "helper-bundle-id", description: "moved helper-bundle-id → mac.helperBundleId" })
    } else {
      this.warnings.push(
        "mac is not an object literal, or a spread or computed key may set its options, so helper-bundle-id was left in place; move it to mac.helperBundleId by hand. " +
          "See https://www.electron.build/docs/migration/v27-config-changes#buildhelper-bundle-id"
      )
    }
  }

  private ruleSquirrelNoMsi(root: any): void {
    const ts = this.ts
    const sq = this.getObjectProp(root, "squirrelWindows")
    if (sq == null) {
      return
    }
    // Not auto-migrated (different bundle layout) — left in place so the build fails with a targeted message.
    if (this.getProp(sq, "customSquirrelVendorDir") != null) {
      this.warnings.push(
        "squirrelWindows.customSquirrelVendorDir was removed in v27 and cannot be migrated automatically. " +
          'Supply the custom bundle via toolsets.squirrel: { url: "file:///abs/path" } — the bundle must contain an electron-winstaller/vendor/ subtree ' +
          "(customSquirrelVendorDir pointed at the vendor files directly) — or remove the key to use the default Squirrel bundle."
      )
    }
    const noMsi = this.getProp(sq, "noMsi")
    const noMsiValue = noMsi == null ? null : this.memberValue(noMsi)
    if (noMsiValue == null) {
      return
    }
    if (this.getProp(sq, "msi") != null) {
      this.removeProp(noMsi)
    } else {
      // a shorthand is negated as its variable
      this.replaceRange(this.start(noMsi), noMsi.end, `msi: ${this.negate(ts.isPropertyAssignment(noMsi) ? noMsi.initializer : noMsiValue)}`)
    }
    this.changes.push({ key: "squirrelWindows.noMsi", description: "replaced squirrelWindows.noMsi → squirrelWindows.msi (inverted boolean)" })
  }

  // Mirrors migrateConfig's migrateCustomNsis: customNsisBinary.debugLogging → <section>.installerDebugLogging (dropped for portable),
  // an emptied or null customNsisBinary / customNsisResources is removed, and a custom bundle is kept and reported, never converted
  // to toolsets.nsis (the bundle layout differs: it must carry the NSIS plugins).
  private ruleCustomNsis(root: any): void {
    const ts = this.ts
    const isNullLiteral = (prop: any) => ts.isPropertyAssignment(prop) && this.unwrap(prop.initializer).kind === ts.SyntaxKind.NullKeyword
    for (const section of NSIS_CONFIG_KEYS) {
      const options = this.getObjectProp(root, section)
      if (options == null) {
        continue
      }
      const binaryPath = `${section}.customNsisBinary`
      const binaryProp = this.getProp(options, "customNsisBinary")
      const binary = this.getObjectProp(options, "customNsisBinary")
      if (binaryProp != null && isNullLiteral(binaryProp)) {
        this.removeProp(binaryProp)
        this.changes.push({ key: binaryPath, description: `removed ${binaryPath}: null (the key was removed in v27)` })
      } else if (binary != null) {
        const found = this.getProp(binary, "debugLogging")
        // A method / accessor named debugLogging is not read; it stays and keeps the key.
        const debugProp = found != null && (ts.isPropertyAssignment(found) || ts.isShorthandPropertyAssignment(found)) ? found : null
        // A shorthand, spread, method or computed key may hold a custom bundle, so only `name: null` counts as unset.
        const keepsBundle = binary.properties.some((p: any) => p !== debugProp && !isNullLiteral(p))
        if (debugProp != null) {
          const valueText = ts.isShorthandPropertyAssignment(debugProp) ? debugProp.name.text : this.valueText(debugProp.initializer, this.propIndentFor(options))
          if (section === "portable") {
            if (!isNullLiteral(debugProp)) {
              this.warnings.push(PORTABLE_DEBUG_LOGGING_DROPPED)
            }
            this.changes.push({ key: `${binaryPath}.debugLogging`, description: `removed ${binaryPath}.debugLogging (no effect on portable targets)` })
          } else if (!isNullLiteral(debugProp) && this.getProp(options, "installerDebugLogging") == null) {
            this.insertIntoObject(options, [`installerDebugLogging: ${valueText}`])
            this.changes.push({ key: `${binaryPath}.debugLogging`, description: `moved ${binaryPath}.debugLogging → ${section}.installerDebugLogging` })
          } else {
            this.changes.push({ key: `${binaryPath}.debugLogging`, description: `removed ${binaryPath}.debugLogging` })
          }
          if (keepsBundle) {
            this.removeProp(debugProp)
          }
        }
        if (keepsBundle) {
          this.warnings.push(legacyKeyMessage(binaryPath))
        } else {
          this.removeProp(binaryProp)
          this.changes.push({ key: binaryPath, description: `removed ${binaryPath} (no custom bundle was set)` })
        }
      } else if (binaryProp != null) {
        this.warnings.push(legacyKeyMessage(binaryPath))
      }

      const resourcesPath = `${section}.customNsisResources`
      const resourcesProp = this.getProp(options, "customNsisResources")
      if (resourcesProp != null && isNullLiteral(resourcesProp)) {
        this.removeProp(resourcesProp)
        this.changes.push({ key: resourcesPath, description: `removed ${resourcesPath}: null (the key was removed in v27)` })
      } else if (resourcesProp != null) {
        this.warnings.push(legacyKeyMessage(resourcesPath))
      }
    }
  }

  private ruleWinSign(root: any): void {
    const ts = this.ts
    const win = this.getObjectProp(root, "win")
    if (win == null) {
      return
    }

    const link = "See https://www.electron.build/docs/migration/v27-config-changes#windows-signing-winsign"
    const isNullProp = (prop: any) => prop != null && ts.isPropertyAssignment(prop) && this.unwrap(prop.initializer).kind === ts.SyntaxKind.NullKeyword
    const isFalseProp = (prop: any) => prop != null && this.memberValue(prop)?.kind === ts.SyntaxKind.FalseKeyword

    // null meant "not configured" in v26; the v27 schema has neither key
    for (const key of ["signtoolOptions", "azureSignOptions"]) {
      const prop = this.getProp(win, key)
      if (isNullProp(prop)) {
        this.removeProp(prop)
        this.changes.push({ key: `win.${key}`, description: `removed win.${key}: null (the key was removed in v27)` })
      }
    }
    const legacyKeys = ["signtoolOptions", "azureSignOptions"].filter(k => this.getProp(win, k) != null && !isNullProp(this.getProp(win, k)))

    const signNode = this.getProp(win, "sign")
    const existingSignIsNull = isNullProp(signNode)
    // `sign: null` is "not configured" in both versions — it neither blocks nor survives a migration below.
    const signSet = signNode != null && !existingSignIsNull

    // Either flag set to false skipped ALL signing in v26, so both map to win.sign: false (signAndEditExecutable
    // also skipped resource editing, which always runs in v27 — that part has no equivalent). A flag that is not a literal may be false, so it
    // is left in place.
    const flags = ["signAndEditExecutable", "signExecutable"].filter(key => this.getProp(win, key) != null)
    const readFlags = flags.filter(key => {
      const value = this.memberValue(this.getProp(win, key))
      return value != null && (this.isLiteral(value) || this.isNullish(value))
    })
    for (const key of flags.filter(key => !readFlags.includes(key))) {
      this.warnings.push(
        `win.${key} is not a literal, so it was left in place; where it is false, set win.sign: false (it disables signing; resource editing always runs in v27), then remove it. ` +
          "See https://www.electron.build/docs/migration/v27-config-changes#winsignexecutable-winsignandeditexecutable-removed"
      )
    }
    const signingDisabled = readFlags.some(key => isFalseProp(this.getProp(win, key)))
    const signIsFalse = isFalseProp(signNode) || (signingDisabled && !signSet)

    // Decided before any edit: win.sign is not created where a spread or computed key may set it, and a v26 option is left in place, with a
    // warning, when it cannot be read or rewritten exactly.
    if (!signSet && (signingDisabled || legacyKeys.length > 0) && this.hasSpreadOrComputed(win)) {
      const keys = [...readFlags, ...legacyKeys].map(k => `win.${k}`)
      this.warnings.push(`win has a spread or computed key, which may set win.sign, so [${keys.join(", ")}] were left in place; move them into win.sign by hand. ${link}`)
      return
    }
    const azureProp = this.getProp(win, "azureSignOptions")
    const azure = legacyKeys.includes("azureSignOptions") ? this.objectLiteral(this.memberValue(azureProp)) : null
    if (!signIsFalse && !signSet && legacyKeys.length > 0) {
      // Azure took priority in v26, so win.signtoolOptions is not migrated either when win.azureSignOptions cannot be read
      const migratedKey = legacyKeys.includes("azureSignOptions") ? "azureSignOptions" : "signtoolOptions"
      if ((migratedKey === "azureSignOptions" ? azure : this.getObjectProp(win, "signtoolOptions")) == null) {
        this.warnings.push(
          `win.${migratedKey} is not an object literal, so migrate-schema cannot read it; it was left in place. ` +
            `Move it to win.sign: { type: "${migratedKey === "azureSignOptions" ? "azure" : "signtool"}", … } by hand. ${link}`
        )
        return
      }
      const reason = azure == null ? null : this.azureNotMovable(azure)
      if (reason != null) {
        this.warnings.push(
          `win.azureSignOptions ${reason}, which migrate-schema cannot rewrite, so it was left in place; move it by hand to win.sign: { type: "azure", … } ` +
            `(an extra key goes into win.sign.additionalMetadata as a string; leave out a null one). ${link}`
        )
        return
      }
    }

    for (const key of readFlags) {
      const prop = this.getProp(win, key)
      this.removeProp(prop)
      if (key === "signAndEditExecutable") {
        if (isFalseProp(prop)) {
          this.warnings.push(
            "win.signAndEditExecutable: false skipped both resource editing and signing. Resource editing always runs and win.sign: false skips signing; no option skips resource editing — apply resources manually if needed. " +
              "See https://www.electron.build/docs/migration/v27-config-changes#winsignexecutable-winsignandeditexecutable-removed"
          )
        }
        this.changes.push({ key: "win.signAndEditExecutable", description: "removed win.signAndEditExecutable (resource editing always runs in v27)" })
      } else {
        this.changes.push({ key: "win.signExecutable", description: "removed win.signExecutable (signing is enabled by default when credentials are available)" })
      }
    }
    if (signingDisabled && !signSet) {
      if (existingSignIsNull) {
        this.removeProp(signNode)
      }
      this.createChild(win, "sign", [], "false")
      this.changes.push({ key: "win.sign", description: "set win.sign: false (signExecutable/signAndEditExecutable: false disabled signing; resource editing runs)" })
    }

    if (signIsFalse) {
      // Signing is switched off, so the legacy options never applied. Only key names are reported — values can hold passwords.
      if (legacyKeys.length > 0) {
        for (const k of legacyKeys) {
          this.removeProp(this.getProp(win, k))
          this.changes.push({ key: `win.${k}`, description: `removed win.${k} (signing is disabled with win.sign: false)` })
        }
        this.warnings.push(
          `win.sign is false (signing disabled), so [${legacyKeys.map(k => `win.${k}`).join(", ")}] had no effect and ${legacyKeys.length === 1 ? "was" : "were"} removed. ` +
            'To sign in v27, replace win.sign: false with win.sign: { type: "signtool" | "azure", … } carrying those options.'
        )
      }
      return
    }

    if (legacyKeys.length === 0) {
      return
    }
    const hasAzure = legacyKeys.includes("azureSignOptions")
    if (signSet) {
      this.warnings.push(
        `win.sign is already set alongside ${hasAzure ? "win.azureSignOptions" : "win.signtoolOptions"}. Remove the legacy key manually after verifying win.sign is correct.`
      )
      return
    }

    if (existingSignIsNull) {
      this.removeProp(signNode)
    }

    if (legacyKeys.length === 2) {
      this.warnings.push(
        "Both win.azureSignOptions and win.signtoolOptions are set. win.signtoolOptions will be dropped and win.azureSignOptions will be migrated to win.sign: { type: 'azure', … } (Azure took priority in v26). Verify the migrated win.sign block is correct for your project."
      )
      this.removeProp(this.getProp(win, "signtoolOptions"))
    }

    if (azure != null) {
      this.buildWinAzureSign(win, azure)
      this.removeProp(azureProp)
      this.changes.push({ key: "win.azureSignOptions", description: 'moved win.azureSignOptions → win.sign: { type: "azure", … }' })
    } else {
      this.buildWinSigntoolSign(win, this.getObjectProp(win, "signtoolOptions"))
      this.removeProp(this.getProp(win, "signtoolOptions"))
      this.changes.push({ key: "win.signtoolOptions", description: 'moved win.signtoolOptions → win.sign: { type: "signtool", … }' })
    }
  }

  /**
   * Why a win.azureSignOptions object literal cannot be moved into win.sign exactly, or null: a spread, method, accessor or computed key, an
   * additionalMetadata that is not an object literal, or an extra key whose value is not a literal (additionalMetadata takes strings).
   */
  private azureNotMovable(azure: any): string | null {
    const ts = this.ts
    for (const p of azure.properties) {
      const name = this.propName(p)
      const value = name == null ? null : this.memberValue(p)
      if (name == null || value == null) {
        return "has a spread, method, accessor or computed key"
      }
      if (name === "additionalMetadata") {
        if (!ts.isObjectLiteralExpression(value) && !this.isNullish(value)) {
          return "sets additionalMetadata to a value that is not an object literal"
        }
      } else if (
        !AZURE_KNOWN_FIELDS.has(name) &&
        !(ts.isStringLiteralLike(value) || ts.isTemplateExpression(value) || this.scalarLiteral(value) !== undefined || this.isNullish(value))
      ) {
        return `sets ${name} to a value that is not a literal`
      }
    }
    return null
  }

  private buildWinSigntoolSign(win: any, signtool: any): void {
    const ts = this.ts
    const childIndent = this.propIndentFor(win) + this.indentUnit
    const entries: string[] = []
    for (const p of signtool.properties) {
      if (ts.isPropertyAssignment(p) && this.propName(p) === "type") {
        continue
      }
      entries.push(this.entryText(p, childIndent))
    }
    entries.push('type: "signtool"')
    this.createChild(win, "sign", entries)
  }

  /** Moves a win.azureSignOptions that azureNotMovable accepts into win.sign, its extra keys into additionalMetadata as migrateConfig does. */
  private buildWinAzureSign(win: any, azure: any): void {
    const ts = this.ts
    const childIndent = this.propIndentFor(win) + this.indentUnit
    const metaIndent = childIndent + this.indentUnit

    const knownEntries: string[] = []
    const extraEntries: string[] = []
    const extraKeys: string[] = []
    let existingMeta: any = null

    for (const p of azure.properties) {
      const name = this.propName(p) ?? ""
      const value = this.memberValue(p)
      if (name === "type") {
        continue
      }
      if (name === "additionalMetadata") {
        existingMeta = this.objectLiteral(value)
        continue
      }
      if (AZURE_KNOWN_FIELDS.has(name)) {
        knownEntries.push(this.entryText(p, childIndent))
        continue
      }
      // v26 typed the extra keys as string | null and validated with ajv coerceTypes, which turned false and 0 into null and true and other
      // numbers into their string; it left null out of the Invoke-TrustedSigning command
      const scalar = this.isNullish(value) ? null : this.scalarLiteral(value)
      if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) {
        extraEntries.push(this.entryText(p, metaIndent))
        extraKeys.push(name)
      } else if (scalar == null || scalar === false || scalar === 0) {
        this.changes.push({
          key: `win.azureSignOptions.${name}`,
          description: `removed win.azureSignOptions.${name}: ${ts.isIdentifier(value) ? "undefined" : String(scalar)} (v26 left it out of the signing command)`,
        })
      } else {
        extraEntries.push(`${this.text.slice(this.start(p.name), p.name.end)}: ${JSON.stringify(String(scalar))}`)
        extraKeys.push(name)
      }
    }

    // the extra keys win over the ones additionalMetadata already has, as in migrateConfig
    const metaEntries = [
      ...(existingMeta == null ? [] : existingMeta.properties.filter((p: any) => !extraKeys.includes(this.propName(p) ?? "")).map((p: any) => this.entryText(p, metaIndent))),
      ...extraEntries,
    ]
    const signEntries = [...knownEntries]
    if (metaEntries.length > 0) {
      signEntries.push(`additionalMetadata: ${this.objectLiteralTextAt(metaEntries, childIndent)}`)
    }
    if (extraKeys.length > 0) {
      this.changes.push({ key: "win.azureSignOptions", description: `moved extra keys [${extraKeys.join(", ")}] into win.sign.additionalMetadata` })
    }
    signEntries.push('type: "azure"')
    this.createChild(win, "sign", signEntries)
  }

  /**
   * Mirrors migrateConfig's migrateMacSigning. `inheritedCustomSigner` names the section whose custom signer a mas / masDev section without a
   * sign of its own inherits, and `passesSignerToMasDev` is set for a mas section through which a masDev with an identity of its own inherits
   * the custom signer of mac (see run). Returns the sign the section has after the migration, which a mas or masDev section after it inherits:
   * "custom" for a custom signer (a sign that is not an object literal, null or undefined: a string, a template literal, a function, a method,
   * a variable, a call, require(), …), "other" for a sign object or null, and undefined for none.
   */
  private ruleMacSigning(platform: any, name: string, inheritedCustomSigner: string | undefined, passesSignerToMasDev: boolean): "custom" | "other" | undefined {
    const ts = this.ts

    // Removed outright, not moved: ElectronSignOptions omits these and the schema rejects them.
    for (const field of MAC_SIGN_REMOVED_FIELDS) {
      const prop = this.getProp(platform, field)
      if (prop != null) {
        this.removeProp(prop)
        this.changes.push({
          key: `${name}.${field}`,
          description: `removed ${name}.${field} (@electron/osx-sign 2.x dropped the spctl --assess step; there is no ${name}.sign.${field})`,
        })
      }
    }

    const present = MAC_SIGN_FIELDS.filter(f => this.getProp(platform, f) != null)
    const signIgnore = this.getProp(platform, "signIgnore")
    const hasSignIgnore = signIgnore != null
    const existingSignProp = this.getProp(platform, "sign")
    const existingSign = existingSignProp != null && ts.isPropertyAssignment(existingSignProp) ? this.unwrap(existingSignProp.initializer) : null
    // A string path, a function or a method is a custom signer
    const signIsCustom =
      existingSignProp != null &&
      (!ts.isPropertyAssignment(existingSignProp)
        ? !ts.isShorthandPropertyAssignment(existingSignProp)
        : ts.isStringLiteralLike(existingSign) || ts.isTemplateExpression(existingSign) || ts.isArrowFunction(existingSign) || ts.isFunctionExpression(existingSign))
    const signIsNull = existingSign != null && existingSign.kind === ts.SyntaxKind.NullKeyword
    const signIsUnset = this.hasNoSign(platform)
    // the sign of the section where the migration sets none
    const keptSign = signIsUnset ? undefined : signIsNull || (existingSign != null && ts.isObjectLiteralExpression(existingSign)) ? "other" : "custom"
    // a bare `sign: null` is removed, or replaced with an empty sign object next to an inherited custom signer, as migrateConfig rewrites it
    const rewriteBareSignNull = (): "other" | undefined => {
      this.changes.push(bareSignNullChange(name, inheritedCustomSigner))
      if (inheritedCustomSigner == null) {
        this.removeProp(existingSignProp)
        return undefined
      }
      this.replaceValue(existingSignProp.initializer, "{}")
      return "other"
    }

    if (present.length === 0 && !hasSignIgnore) {
      return signIsNull ? rewriteBareSignNull() : keptSign
    }

    const fields = [...present, ...(hasSignIgnore ? ["signIgnore"] : [])]
    if (signIsCustom) {
      this.warnings.push(customSignerOptionsWarning(name, fields))
      return "custom"
    }
    // Any other sign that is not an object literal, null or undefined (a shorthand, a call, a variable, a condition, …) may be either
    if (this.childState(platform, "sign") === "unreadable") {
      this.warnings.push(
        `${name}.sign is not an object literal, or a spread or computed key may set it, so [${fields.join(", ")}] were left in place: move them into ${name}.sign if it holds signing options, ` +
          "or drop them if it is a custom signer. See https://www.electron.build/docs/migration/v27-config-changes#macos-signing-macsign"
      )
      return keptSign
    }
    // As in migrateConfig: identity: null skips signing whichever signer is set, so the sign object it moves into, with the other fields of the
    // section, replaces no signer that runs, unless masDev inherits the custom signer through this section. In a section without identity: null,
    // a null that means "unset" is removed, and any other field lands in a sign object, which replaces the inherited custom signer.
    const setsSignOption = this.isNullMember(this.getProp(platform, "identity"))
      ? passesSignerToMasDev
      : fields.some(f => !this.isNullMember(this.getProp(platform, f)) || !MAC_NULL_MEANS_UNSET_FIELDS.has(f))
    if (signIsUnset && inheritedCustomSigner != null && setsSignOption) {
      // the nulls that mean "unset" are removed as usual; the other fields are left for the user
      const kept = fields.filter(f => !this.dropNullField(this.getProp(platform, f), f, name))
      this.warnings.push(inheritedCustomSignerWarning(inheritedCustomSigner, name, kept))
      this.signingFieldsLeftNextToInheritedSigner.add(platform)
      return undefined
    }

    const sources: { prop: any; renameTo?: string }[] = []
    for (const f of present) {
      const prop = this.getProp(platform, f)
      if (this.dropNullField(prop, f, name)) {
        continue
      }
      sources.push({ prop })
      this.changes.push({ key: `${name}.${f}`, description: `moved ${name}.${f} → ${name}.sign.${f}` })
    }
    if (hasSignIgnore && !this.dropNullField(signIgnore, "signIgnore", name)) {
      sources.push({ prop: signIgnore, renameTo: "ignore" })
      this.changes.push({ key: `${name}.signIgnore`, description: `renamed ${name}.signIgnore → ${name}.sign.ignore` })
    }

    // A bare `sign: null` is replaced by the options object, or rewritten when every moved field was a dropped null.
    if (sources.length > 0) {
      this.moveInto(platform, "sign", sources, [], /* treatNullAsAbsent */ true)
      return "other"
    }
    return signIsNull ? rewriteBareSignNull() : keptSign
  }

  /** True when `section` sets no `sign`, or `sign: undefined`, which deepAssign skips. */
  private hasNoSign(section: any): boolean {
    const prop = this.getProp(section, "sign")
    return prop == null || this.isUndefinedMember(prop)
  }

  /** Drops a v26 `null` ("unset") for a field whose v27 type has no null branch. Returns true when dropped. */
  private dropNullField(prop: any, field: string, name: string): boolean {
    const ts = this.ts
    if (!MAC_NULL_MEANS_UNSET_FIELDS.has(field) || !ts.isPropertyAssignment(prop) || this.unwrap(prop.initializer).kind !== ts.SyntaxKind.NullKeyword) {
      return false
    }
    this.removeProp(prop)
    this.changes.push({ key: `${name}.${field}`, description: `removed ${name}.${field}: null (null meant "unset" in v26; the v27 option does not accept null)` })
    return true
  }

  private ruleMacUniversal(platform: any, name: string): void {
    const present = MAC_UNIVERSAL_FIELDS.filter(f => this.getProp(platform, f) != null)
    if (present.length === 0) {
      return
    }
    const state = this.childState(platform, "universal")
    if (state === "null" || state === "unreadable") {
      this.warnings.push(
        `${name}.universal is not an object literal, or a spread or computed key may set it, so [${present.join(", ")}] were left in place; move them into ${name}.universal by hand. ` +
          "See https://www.electron.build/docs/migration/v27-config-changes#macuniversal"
      )
      return
    }
    const sources: { prop: any }[] = []
    for (const f of present) {
      const prop = this.getProp(platform, f)
      if (!this.dropNullField(prop, f, name)) {
        this.changes.push({ key: `${name}.${f}`, description: `moved ${name}.${f} → ${name}.universal.${f}` })
        sources.push({ prop })
      }
    }
    if (sources.length > 0) {
      this.moveInto(platform, "universal", sources, [])
    }
  }

  /**
   * Mirrors migrateConfig's `migrateFileOptions`: flat `files` / `extraResources` / `extraFiles` → `fileOptions`. `extraEntries` (from
   * ruleIncludePdb, which returns none for a `fileOptions` that is not an object literal) go into the same `fileOptions`.
   */
  private ruleFileOptions(holder: any, prefix: string, extraEntries: string[] = []): void {
    const present = FILE_OPTION_KEYS.filter(key => this.getProp(holder, key) != null)
    if (present.length === 0 && extraEntries.length === 0) {
      return
    }
    const existing = this.getObjectProp(holder, "fileOptions")
    const state = this.childState(holder, "fileOptions")
    if (state === "unreadable") {
      const reason = this.getProp(holder, "fileOptions") != null && existing == null ? "is not an object literal" : "may be set by a spread or computed key"
      this.warnings.push(
        `${prefix}fileOptions ${reason}; move ${present.map(key => prefix + key).join(", ")} into it manually. ` +
          "See https://www.electron.build/docs/migration/v27-config-changes#file-options-fileoptions"
      )
      return
    }

    const sources: { prop: any }[] = []
    for (const key of present) {
      const prop = this.getProp(holder, key)
      const conflict = existing != null && this.getProp(existing, key) != null
      if (conflict) {
        this.removeProp(prop)
        this.warnings.push(fileOptionsConflictWarning(prefix, key))
      } else {
        sources.push({ prop })
      }
      this.changes.push(fileOptionsChange(prefix, key, conflict))
    }
    if (sources.length > 0 || extraEntries.length > 0) {
      // a null fileOptions is replaced by the object moveInto creates
      this.moveInto(holder, "fileOptions", sources, extraEntries, /* treatNullAsAbsent */ true)
    }
  }

  /**
   * Mirrors migrateConfig's `migrateIncludePdb`: `includePdb: true` → `fileOptions.excludedExts: ["default", "!pdb"]` ("!pdb" is added to an
   * existing root list instead, and to each platform-level list, which replaces the root one); `false` → `fileOptions.excludedExts: ["default"]`
   * (unless a root list is set), so that it keeps overriding an `includePdb: true` of another config layer; `undefined` is removed. Literals are read as v26 coerced them. A
   * value the AST cannot read, or one v26 rejected, is left in place with a warning. A string-literal `excludedExts` is a one-entry list, which
   * becomes an array literal when "!pdb" is added to it. Returns the `excludedExts` entry for ruleFileOptions to add to the root `fileOptions`.
   */
  private ruleIncludePdb(root: any): string[] {
    const ts = this.ts
    const link = "See https://www.electron.build/docs/migration/v27-config-changes#includepdb-fileoptionsexcludedexts"
    const prop = this.getProp(root, "includePdb")
    if (prop == null) {
      return []
    }
    const value = ts.isPropertyAssignment(prop) ? this.unwrap(prop.initializer) : null
    if (value == null || !(this.isLiteral(value) || (ts.isIdentifier(value) && value.text === "undefined"))) {
      this.warnings.push(
        "includePdb is not a literal true or false, so it was left in place. The build excludes .pdb files by default: remove includePdb, " +
          'and where it is true set fileOptions.excludedExts: ["default", "!pdb"] (e.g. excludedExts: <condition> ? ["default", "!pdb"] : ["default"]). ' +
          link
      )
      return []
    }
    const includePdb = v26IncludePdb(this.scalarLiteral(value))
    if (includePdb == null && !ts.isIdentifier(value)) {
      this.warnings.push(INCLUDE_PDB_NOT_BOOLEAN)
      return []
    }
    // `undefined` never overrode another layer's value in v26
    if (includePdb == null) {
      this.removeProp(prop)
      this.changes.push({ key: "includePdb", description: INCLUDE_PDB_CHANGES.removed })
      return []
    }

    const fileOptionsProp = this.getProp(root, "fileOptions")
    const fileOptions = this.getObjectProp(root, "fileOptions")
    if (fileOptionsProp != null && fileOptions == null && this.propValue(root, "fileOptions")?.kind !== ts.SyntaxKind.NullKeyword) {
      this.warnings.push(`fileOptions is not an object literal; ${includePdbManualStep(includePdb)}`)
      // a platform list replaces the root one, so it gets "!pdb" whatever the root list is
      if (includePdb) {
        this.appendPdbToPlatformLists(root)
      }
      return []
    }
    const listProp = fileOptions == null ? null : this.getProp(fileOptions, "excludedExts")
    const list = this.propValue(fileOptions, "excludedExts")
    if (list !== undefined && list.kind !== ts.SyntaxKind.NullKeyword && !this.isExcludedExtsLiteral(list)) {
      this.warnings.push(
        (includePdb
          ? 'fileOptions.excludedExts is not a string or array literal (or a spread may set it); add "!pdb" to it and remove includePdb: true manually.'
          : 'fileOptions.excludedExts is not a string or array literal (or a spread may set it); remove includePdb: false manually, and set excludedExts: ["default"] where it is unset (written out, it keeps overriding an includePdb: true from another config layer).') +
          ` ${link}`
      )
      if (includePdb) {
        this.appendPdbToPlatformLists(root)
      }
      return []
    }

    // "!pdb" appended to a list whose elements cannot be read could leave only removals (e.g. an empty spread), which the build rejects
    if (includePdb && list !== undefined && list.kind !== ts.SyntaxKind.NullKeyword && this.listExcludesPdb(list) == null) {
      this.warnings.push(
        `fileOptions.excludedExts has elements that cannot be read (a spread, an identifier, …); if it excludes .pdb files, add "!pdb" to it, and remove includePdb: true manually. ${link}`
      )
      this.appendPdbToPlatformLists(root)
      return []
    }

    this.removeProp(prop)
    const replacement = includePdb ? '["default", "!pdb"]' : '["default"]'
    const created = includePdb ? INCLUDE_PDB_CHANGES.created : INCLUDE_PDB_CHANGES.overridesParent
    let entries: string[] = []
    if (list === undefined && listProp == null) {
      entries = [`excludedExts: ${replacement}`]
      this.changes.push({ key: "includePdb", description: created })
    } else if (list === undefined || list.kind === ts.SyntaxKind.NullKeyword) {
      // `excludedExts: null` / `undefined`
      this.replaceValue(listProp.initializer, replacement)
      this.changes.push({ key: "includePdb", description: created })
    } else if (!includePdb) {
      // the root list already replaces the parent's
      this.changes.push({ key: "includePdb", description: this.listExcludesPdb(list) === false ? INCLUDE_PDB_CHANGES.listKeepsPdb : INCLUDE_PDB_CHANGES.removed })
    } else if (this.listExcludesPdb(list)) {
      this.appendPdbRemoval(list)
      this.changes.push({ key: "includePdb", description: INCLUDE_PDB_CHANGES.appended })
    } else {
      this.changes.push({ key: "includePdb", description: INCLUDE_PDB_CHANGES.unneeded })
    }
    if (!includePdb) {
      return entries
    }

    this.appendPdbToPlatformLists(root)
    return entries
  }

  /** For `includePdb: true`: adds "!pdb" to each platform-level `fileOptions.excludedExts` that excludes `.pdb` files, since it replaces the root list. */
  private appendPdbToPlatformLists(root: any): void {
    const ts = this.ts
    const link = "See https://www.electron.build/docs/migration/v27-config-changes#includepdb-fileoptionsexcludedexts"
    for (const platform of ALL_PLATFORM_KEYS) {
      const platformValue = this.propValue(root, platform)
      if (platformValue !== undefined && platformValue.kind !== ts.SyntaxKind.NullKeyword && !ts.isObjectLiteralExpression(platformValue)) {
        this.warnings.push(`${platform} cannot be read; if its fileOptions.excludedExts excludes .pdb files, add "!pdb" to it manually (includePdb: true). ${link}`)
        continue
      }
      const platformFileOptions = this.propValue(this.objectLiteral(platformValue), "fileOptions")
      // A fileOptions the AST cannot read may set excludedExts.
      const platformList =
        platformFileOptions === undefined || this.isLiteral(platformFileOptions) ? this.propValue(this.objectLiteral(platformFileOptions), "excludedExts") : platformFileOptions
      if (platformList === undefined || platformList.kind === ts.SyntaxKind.NullKeyword) {
        continue
      }
      const excludesPdb = this.isExcludedExtsLiteral(platformList) ? this.listExcludesPdb(platformList) : null
      if (excludesPdb == null) {
        this.warnings.push(`${platform}.fileOptions.excludedExts cannot be read; if it excludes .pdb files, add "!pdb" to it manually (includePdb: true). ${link}`)
      } else if (excludesPdb) {
        this.appendPdbRemoval(platformList)
        this.changes.push(platformExcludedExtsPdbChange(platform))
      }
    }
  }

  /** True for an `excludedExts` value ruleIncludePdb can read and edit: an array literal, or a string literal (a one-entry list). */
  private isExcludedExtsLiteral(list: any): boolean {
    return this.ts.isArrayLiteralExpression(list) || this.ts.isStringLiteralLike(list)
  }

  /** `excludesPdb` for an array or string literal, or null when an array element cannot be read (an identifier, a spread, …). */
  private listExcludesPdb(list: any): boolean | null {
    const ts = this.ts
    if (ts.isStringLiteralLike(list)) {
      return excludesPdb([list.text])
    }
    const elements = list.elements.map((el: any) => this.unwrap(el))
    // a non-string literal is skipped, as migrateConfig does; a spread, an identifier or a call could hold anything
    if (elements.some((el: any) => !this.isLiteral(el))) {
      return null
    }
    return excludesPdb(elements.filter((el: any) => ts.isStringLiteralLike(el)).map((el: any) => el.text))
  }

  /** Adds "!pdb" to an array literal, or turns a string literal into an array literal of it (its text kept) and "!pdb". */
  private appendPdbRemoval(list: any): void {
    if (this.ts.isStringLiteralLike(list)) {
      this.replaceValue(list, `[${this.text.slice(this.start(list), list.end)}, "!pdb"]`)
    } else {
      this.appendToArray(list, '"!pdb"')
    }
  }

  /** Appends `elementText` to a non-empty array literal, on a line of its own when the closing bracket is on one. */
  private appendToArray(list: any, elementText: string): void {
    const last = list.elements[list.elements.length - 1]
    const closePos = list.end - 1
    const lineStart = this.text.lastIndexOf("\n", closePos - 1) + 1
    if (lineStart <= last.end || this.text.slice(lineStart, closePos).trim() !== "") {
      this.insertEdit(last.end, `, ${elementText}`)
      return
    }
    // Before the line of the closing bracket, so a comment after the last element stays on its line.
    const trailingComma = list.elements.hasTrailingComma === true
    if (!trailingComma) {
      this.insertEdit(last.end, ",")
    }
    this.insertEdit(lineStart, `${this.lineIndentAt(this.start(last))}${elementText}${trailingComma ? "," : ""}\n`)
  }

  private ruleElectronDownload(root: any): void {
    const ts = this.ts
    const link = "See https://www.electron.build/docs/migration/v27-config-changes#electrondownload-electronget"
    const reshape = "mirror → mirrorOptions.mirror, isVerifyChecksum: false → unsafelyDisableChecksums: true"
    let sourceKey: "electronDownload" | "electronGet" = "electronDownload"
    let prop = this.getProp(root, "electronDownload")
    if (prop == null) {
      // A hand-renamed `electronGet` that still carries the v26 shape.
      prop = this.getProp(root, "electronGet")
      const electronGet = prop == null ? null : this.memberValue(prop)
      if (prop != null && (electronGet == null || !(this.isLiteral(electronGet) || this.isNullish(electronGet)))) {
        this.warnings.push(
          `electronGet is not an object literal, so migrate-schema cannot read it; if it sets electronDownload options, reshape them by hand (${reshape}). ${link}`
        )
        return
      }
      if (electronGet == null || !ts.isObjectLiteralExpression(electronGet) || !electronGet.properties.some((p: any) => isLegacyElectronDownloadKey(this.propName(p) ?? ""))) {
        return
      }
      sourceKey = "electronGet"
    } else if (this.getProp(root, "electronGet") != null) {
      this.warnings.push(
        "Both electronDownload and electronGet are set; merge electronDownload into electronGet manually (mirror → mirrorOptions.mirror, isVerifyChecksum: false → unsafelyDisableChecksums: true)."
      )
      return
    }
    const old = this.memberValue(prop)
    if (old == null || !ts.isObjectLiteralExpression(old)) {
      // a literal that is not an object (null, …) is renamed as it is; a value the AST cannot read may hold the v26 options
      if (old == null || !(this.isLiteral(old) || this.isNullish(old))) {
        this.warnings.push(`electronDownload is not an object literal, so it was left in place; rename it to electronGet and move ${reshape} by hand. ${link}`)
        return
      }
      this.renameKey(prop, "electronGet")
      this.changes.push({ key: "electronDownload", description: "renamed electronDownload → electronGet" })
      return
    }
    const mirrorOptionsProp = this.getProp(old, "mirrorOptions")
    const mirrorOptions = mirrorOptionsProp == null ? null : this.memberValue(mirrorOptionsProp)
    const readable = (value: any) => value != null && (ts.isObjectLiteralExpression(value) || this.isNullish(value))
    if (old.properties.some((p: any) => this.propName(p) == null || this.memberValue(p) == null) || (mirrorOptionsProp != null && !readable(mirrorOptions))) {
      this.warnings.push(
        `${sourceKey} has a spread, method, accessor or computed key, or a mirrorOptions that is not an object literal, which migrate-schema cannot reshape, so it was left in place; ` +
          `rewrite it by hand as electronGet (${reshape}), without ${ELECTRON_DOWNLOAD_DROPPED.join(", ")}: electronGet has no key for them. ${ELECTRON_DOWNLOAD_DROPPED_REPLACEMENTS} ${link}`
      )
      return
    }

    const childIndent = this.propIndentFor(root) + this.indentUnit
    const entries: string[] = []
    const dropped: string[] = []
    let mirrorEntry: string | null = null

    for (const p of old.properties) {
      const name = this.propName(p) ?? ""
      if (name === "mirror") {
        // a shorthand keeps its variable
        mirrorEntry = this.entryText(p, childIndent + this.indentUnit)
        continue
      }
      if (name === "isVerifyChecksum") {
        if (this.memberValue(p).kind === ts.SyntaxKind.FalseKeyword) {
          // an unsafelyDisableChecksums that is also set wins, as in migrateConfig
          if (this.getProp(old, "unsafelyDisableChecksums") == null) {
            entries.push("unsafelyDisableChecksums: true")
          }
        } else {
          this.warnings.push("electronGet: isVerifyChecksum had a non-false value; review electronGet.unsafelyDisableChecksums manually.")
        }
        continue
      }
      if ((ELECTRON_DOWNLOAD_DROPPED as readonly string[]).includes(name)) {
        dropped.push(name)
        continue
      }
      if (name === "mirrorOptions") {
        continue
      }
      entries.push(this.entryText(p, childIndent))
    }

    if (mirrorEntry != null || mirrorOptionsProp != null) {
      const moInner: string[] = []
      if (mirrorOptions != null && ts.isObjectLiteralExpression(mirrorOptions)) {
        for (const p of mirrorOptions.properties) {
          moInner.push(this.entryText(p, childIndent + this.indentUnit))
        }
      }
      // a mirror mirrorOptions already has wins, as in migrateConfig
      if (mirrorEntry != null && !(mirrorOptions != null && ts.isObjectLiteralExpression(mirrorOptions) && this.getProp(mirrorOptions, "mirror") != null)) {
        moInner.push(mirrorEntry)
      }
      entries.push(`mirrorOptions: ${this.objectLiteralTextAt(moInner, childIndent)}`)
    }

    if (dropped.length > 0) {
      this.warnings.push(electronDownloadDroppedWarning(dropped))
    }

    this.removeProp(prop)
    this.createChild(root, "electronGet", entries)
    this.changes.push({
      key: sourceKey,
      description:
        sourceKey === "electronDownload"
          ? "renamed electronDownload → electronGet (mirror → mirrorOptions.mirror; isVerifyChecksum → unsafelyDisableChecksums)"
          : "reshaped electronGet to the v27 options (mirror → mirrorOptions.mirror; isVerifyChecksum → unsafelyDisableChecksums)",
    })
  }

  // ── Edit primitives ───────────────────────────────────────────────────────

  /**
   * How `parent.<key>` can take moved entries: "absent" (no such member), "null" (`key: null` or `key: undefined`), "object" (`key: <object
   * literal>`), or "unreadable": a shorthand, a method or accessor, another value, an object literal with a spread or computed key, or a spread
   * or computed key in `parent` after the member (anywhere when it is absent), which may set the key itself.
   */
  private childState(parent: any, key: string): "absent" | "null" | "object" | "unreadable" {
    const ts = this.ts
    const prop = this.getProp(parent, key)
    if (parent.properties.slice(prop == null ? 0 : parent.properties.indexOf(prop) + 1).some((p: any) => this.isSpreadOrComputed(p))) {
      return "unreadable"
    }
    if (prop == null) {
      return "absent"
    }
    const value = ts.isPropertyAssignment(prop) ? this.unwrap(prop.initializer) : null
    if (value == null) {
      return "unreadable"
    }
    if (this.isNullish(value)) {
      return "null"
    }
    return ts.isObjectLiteralExpression(value) && !this.hasSpreadOrComputed(value) ? "object" : "unreadable"
  }

  /**
   * Moves `sources` properties into a child object `childKey` of `parent`, creating it when absent (and replacing a `null` / `undefined` one
   * when `treatNullAsAbsent`). A key the child object already has takes the moved value, as in migrateConfig. Returns false, without an edit,
   * when the child cannot take them (see childState; the caller warns).
   */
  private moveInto(parent: any, childKey: string, sources: { prop: any; renameTo?: string }[], extraEntries: string[], treatNullAsAbsent = false): boolean {
    const state = this.childState(parent, childKey)
    if (state === "unreadable" || (state === "null" && !treatNullAsAbsent)) {
      return false
    }

    if (state === "object") {
      const existingObj = this.getObjectProp(parent, childKey)
      const childIndent = this.propIndentFor(existingObj)
      const entries: string[] = []
      const place = (key: string, entry: string) => {
        const existing = this.getProp(existingObj, key)
        if (existing == null) {
          entries.push(entry)
        } else {
          this.replaceRange(this.start(existing), existing.end, entry)
        }
      }
      for (const s of sources) {
        place(s.renameTo ?? this.propName(s.prop) ?? "", this.entryText(s.prop, childIndent, s.renameTo))
        this.removeProp(s.prop)
      }
      for (const entry of extraEntries) {
        place(entry.slice(0, entry.indexOf(":")), entry)
      }
      this.insertIntoObject(existingObj, entries)
      return true
    }

    const childIndent = this.propIndentFor(parent) + this.indentUnit
    const entries = sources.map(s => this.entryText(s.prop, childIndent, s.renameTo)).concat(extraEntries)
    for (const s of sources) {
      this.removeProp(s.prop)
    }
    if (state === "null") {
      // replaced by the object createChild adds
      this.removeProp(this.getProp(parent, childKey))
    }
    this.createChild(parent, childKey, entries)
    return true
  }

  /** Prepends `childKey: { entries }` (or `childKey: rawValue`) as the first property of `parent`. */
  private createChild(parent: any, childKey: string, entries: string[], rawValue?: string): void {
    const parentPropIndent = this.propIndentFor(parent)
    const value = rawValue != null ? rawValue : this.objectLiteralTextAt(entries, parentPropIndent)
    const braceEnd = this.start(parent) + 1
    this.insertEdit(braceEnd, `\n${parentPropIndent}${childKey}: ${value},`)
  }

  /** Inserts already-built "key: value" entries as the first properties of `objLit`. */
  private insertIntoObject(objLit: any, entries: string[]): void {
    if (entries.length === 0) {
      return
    }
    const propIndent = this.propIndentFor(objLit)
    const braceEnd = this.start(objLit) + 1
    const body = entries.map(e => `\n${propIndent}${e},`).join("")
    if (objLit.properties.length > 0) {
      this.insertEdit(braceEnd, body)
    } else {
      const objLineIndent = this.lineIndentAt(this.start(objLit))
      this.insertEdit(braceEnd, body + `\n${objLineIndent}`)
    }
  }

  /** Renders a multi-line object literal whose closing brace aligns to `braceIndent`. */
  private objectLiteralTextAt(entries: string[], braceIndent: string): string {
    if (entries.length === 0) {
      return "{}"
    }
    const propIndent = braceIndent + this.indentUnit
    const body = entries.map(e => `\n${propIndent}${e},`).join("")
    return `{${body}\n${braceIndent}}`
  }

  private removeProp(prop: any): void {
    if (prop == null) {
      return
    }
    this.replaceRange(prop.pos, this.endWithTrailingComma(prop), "")
  }

  private renameKey(prop: any, newName: string): void {
    this.replaceRange(this.start(prop.name), prop.name.end, newName)
  }

  private replaceValue(valueNode: any, newText: string): void {
    this.replaceRange(this.start(valueNode), valueNode.end, newText)
  }

  /** "key: value" text for a property, re-indenting a multi-line value to `targetIndent`. */
  private entryText(prop: any, targetIndent: string, renameTo?: string): string {
    if (prop.name == null) {
      // Spread assignment (`...x`) or other nameless member — capture verbatim, re-indented.
      return this.reindent(this.text.slice(this.start(prop), prop.end), this.lineIndentAt(this.start(prop)), targetIndent)
    }
    const keyText = renameTo != null ? renameTo : this.text.slice(this.start(prop.name), prop.name.end)
    if (this.ts.isPropertyAssignment(prop)) {
      return `${keyText}: ${this.valueText(prop.initializer, targetIndent)}`
    }
    if (this.ts.isShorthandPropertyAssignment(prop)) {
      // a renamed shorthand keeps its variable as the value
      return renameTo != null && renameTo !== prop.name.text ? `${renameTo}: ${prop.name.text}` : keyText
    }
    // Method / accessor — captured verbatim with the key renamed, re-indented.
    const head = this.text.slice(this.start(prop), this.start(prop.name))
    const tail = this.text.slice(prop.name.end, prop.end)
    return this.reindent(head + keyText + tail, this.lineIndentAt(this.start(prop)), targetIndent)
  }

  /** Source text of a value node, re-indenting continuation lines from its original to `targetIndent`. */
  private valueText(valueNode: any, targetIndent: string): string {
    const raw = this.text.slice(this.start(valueNode), valueNode.end)
    if (!raw.includes("\n")) {
      return raw
    }
    const fromIndent = this.lineIndentAt(this.start(valueNode))
    return this.reindent(raw, fromIndent, targetIndent)
  }

  private mergeArrays(valueNodes: any[]): string {
    const ts = this.ts
    const elems: string[] = []
    for (const v of valueNodes) {
      const node = this.unwrap(v)
      if (ts.isArrayLiteralExpression(node)) {
        for (const el of node.elements) {
          elems.push(this.text.slice(this.start(el), el.end))
        }
      } else {
        elems.push(this.text.slice(this.start(node), node.end))
      }
    }
    return `[${elems.join(", ")}]`
  }

  private negate(valueNode: any): string {
    const ts = this.ts
    if (valueNode.kind === ts.SyntaxKind.TrueKeyword) {
      return "false"
    }
    if (valueNode.kind === ts.SyntaxKind.FalseKeyword) {
      return "true"
    }
    return `!(${this.text.slice(this.start(valueNode), valueNode.end)})`
  }

  // ── Low-level helpers ──────────────────────────────────────────────────────

  private start(node: any): number {
    return node.getStart(this.sf)
  }

  private getProp(objLit: any, name: string): any | null {
    const ts = this.ts
    for (const p of objLit.properties) {
      if (p.name == null) {
        continue
      }
      let key: string | undefined
      if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name)) {
        key = p.name.text
      } else {
        continue
      }
      if (key === name) {
        return p
      }
    }
    return null
  }

  private getObjectProp(objLit: any, name: string): any | null {
    const ts = this.ts
    const prop = this.getProp(objLit, name)
    if (prop == null || !ts.isPropertyAssignment(prop)) {
      return null
    }
    const v = this.unwrap(prop.initializer)
    return ts.isObjectLiteralExpression(v) ? v : null
  }

  /**
   * Value of property `name` for the advisory rules: undefined when `objLit` is null or lacks the property (or sets it to `undefined`,
   * which JSON drops), else the unwrapped initializer of a `name: value` property, or a node the AST cannot read: the property itself
   * for a shorthand / method, or a spread / computed key that may set the property (one after it, or anywhere when it is absent).
   */
  private propValue(objLit: any, name: string): any {
    const ts = this.ts
    if (objLit == null) {
      return undefined
    }
    const prop = this.getProp(objLit, name)
    const unread = objLit.properties
      .slice(prop == null ? 0 : objLit.properties.indexOf(prop) + 1)
      .find((p: any) => ts.isSpreadAssignment(p) || (p.name != null && ts.isComputedPropertyName(p.name)))
    if (unread != null || prop == null) {
      return unread
    }
    const value = ts.isPropertyAssignment(prop) ? this.unwrap(prop.initializer) : prop
    return ts.isIdentifier(value) && value.text === "undefined" ? undefined : value
  }

  /** The value of a string, number, boolean or null literal; undefined for any other node. */
  private scalarLiteral(node: any): string | number | boolean | null | undefined {
    const ts = this.ts
    if (ts.isStringLiteralLike(node)) {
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
    return node.kind === ts.SyntaxKind.NullKeyword ? null : undefined
  }

  /** `node` when it is an object literal, else null. */
  private objectLiteral(node: any): any | null {
    return node != null && this.ts.isObjectLiteralExpression(node) ? node : null
  }

  /** The unwrapped value of a `name: value` member, or the identifier of a shorthand `name`; null for a method or accessor, which is not read. */
  private memberValue(prop: any): any | null {
    const ts = this.ts
    if (ts.isPropertyAssignment(prop)) {
      return this.unwrap(prop.initializer)
    }
    return ts.isShorthandPropertyAssignment(prop) ? prop.name : null
  }

  /** Source text of the value of a `name: value` member (re-indented to `targetIndent`), or the variable of a shorthand `name`. */
  private memberValueText(prop: any, targetIndent: string): string {
    return this.ts.isShorthandPropertyAssignment(prop) ? prop.name.text : this.valueText(prop.initializer, targetIndent)
  }

  /** True for `null` and `undefined`. */
  private isNullish(node: any): boolean {
    return node.kind === this.ts.SyntaxKind.NullKeyword || (this.ts.isIdentifier(node) && node.text === "undefined")
  }

  /** True for a `name: null` member. */
  private isNullMember(prop: any): boolean {
    return prop != null && this.ts.isPropertyAssignment(prop) && this.unwrap(prop.initializer).kind === this.ts.SyntaxKind.NullKeyword
  }

  /** True for a `name: undefined` member, which deepAssign skips and the JSON copy migrateConfig reads does not have. */
  private isUndefinedMember(prop: any): boolean {
    const value = this.ts.isPropertyAssignment(prop) ? this.unwrap(prop.initializer) : null
    return value != null && this.ts.isIdentifier(value) && value.text === "undefined"
  }

  /** True for a value the AST reads like JSON: a string, number, boolean, null, or an object / array literal. */
  private isLiteral(node: any): boolean {
    const ts = this.ts
    return (
      ts.isStringLiteralLike(node) ||
      ts.isNumericLiteral(node) ||
      ts.isObjectLiteralExpression(node) ||
      ts.isArrayLiteralExpression(node) ||
      [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)
    )
  }

  private propName(prop: any): string | undefined {
    const ts = this.ts
    if (prop.name != null && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name))) {
      return prop.name.text
    }
    return undefined
  }

  private stringLiteralValue(prop: any): string | undefined {
    const ts = this.ts
    if (prop == null || !ts.isPropertyAssignment(prop)) {
      return undefined
    }
    const v = this.unwrap(prop.initializer)
    return ts.isStringLiteral(v) ? v.text : undefined
  }

  private endWithTrailingComma(prop: any): number {
    let i = prop.end
    while (i < this.text.length && (this.text[i] === " " || this.text[i] === "\t")) {
      i++
    }
    return this.text[i] === "," ? i + 1 : prop.end
  }

  private lineIndentAt(pos: number): string {
    let i = pos
    while (i > 0 && this.text[i - 1] !== "\n") {
      i--
    }
    let j = i
    while (j < this.text.length && (this.text[j] === " " || this.text[j] === "\t")) {
      j++
    }
    return this.text.slice(i, j)
  }

  private detectIndentUnit(root: any): string {
    const braceIndent = this.lineIndentAt(this.start(root))
    for (const p of root.properties) {
      const pi = this.lineIndentAt(this.start(p))
      if (pi.length > braceIndent.length) {
        return pi.slice(braceIndent.length)
      }
    }
    return "  "
  }

  private propIndentFor(objLit: any): string {
    for (const p of objLit.properties) {
      return this.lineIndentAt(this.start(p))
    }
    return this.lineIndentAt(this.start(objLit)) + this.indentUnit
  }

  private reindent(text: string, fromIndent: string, toIndent: string): string {
    const delta = toIndent.length - fromIndent.length
    if (delta === 0) {
      return text
    }
    const lines = text.split("\n")
    return lines
      .map((line, idx) => {
        if (idx === 0) {
          return line
        }
        if (delta > 0) {
          return " ".repeat(delta) + line
        }
        let removed = 0
        let k = 0
        while (k < line.length && removed < -delta && line[k] === " ") {
          k++
          removed++
        }
        return line.slice(k)
      })
      .join("\n")
  }

  private replaceRange(start: number, end: number, text: string): void {
    this.edits.push({ start, end, text })
  }

  private insertEdit(pos: number, text: string): void {
    this.edits.push({ start: pos, end: pos, text })
  }

  apply(): string {
    return this.applyEdits(this.edits, 0, this.text.length)
  }

  /** The source text from `start` to `end` with `edits`, which lie in that range, applied. */
  private applyEdits(edits: Edit[], start: number, end: number): string {
    const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end)
    let out = ""
    let cursor = start
    for (const e of sorted) {
      if (e.start < cursor) {
        throw new Error(`overlapping edits at ${e.start} (cursor ${cursor})`)
      }
      out += this.text.slice(cursor, e.start) + e.text
      cursor = e.end
    }
    out += this.text.slice(cursor, end)
    return out
  }
}
