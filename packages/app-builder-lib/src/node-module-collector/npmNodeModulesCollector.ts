import { assertValidDependencyName, LogMessageByKey } from "./moduleManager.js"
import { NodeModulesCollector } from "./nodeModulesCollector.js"
import { PM } from "./packageManager.js"
import { NpmDependency } from "./types.js"

export class NpmNodeModulesCollector extends NodeModulesCollector<NpmDependency, string> {
  public readonly installOptions = {
    manager: PM.NPM,
    lockfile: "package-lock.json",
  }

  protected getArgs(): string[] {
    return ["list", "-a", "--include", "prod", "--include", "optional", "--omit", "dev", "--json", "--long", "--silent", "--loglevel=error"]
  }

  protected async collectAllDependencies(tree: NpmDependency) {
    for (const [key, value] of Object.entries(tree.dependencies || {})) {
      const { id: childDependencyId, pkgOverride } = this.normalizePackageVersion(key, value)

      // Only skip if this exact version is already collected AND it's a duplicate reference
      // We need to collect nested versions even if a different version exists at top level
      if (this.isDuplicatedNpmDependency(value)) {
        // This is a reference to a package already defined elsewhere in the tree
        // Still add it to allDependencies if we haven't seen this exact version yet
        if (!this.allDependencies.has(childDependencyId)) {
          this.allDependencies.set(childDependencyId, pkgOverride)
        }
        this.cache.logSummary[LogMessageByKey.PKG_DUPLICATE_REF].push(childDependencyId)
        continue
      }

      // Always store this dependency and recurse into its children
      this.allDependencies.set(childDependencyId, pkgOverride)
      await this.collectAllDependencies(pkgOverride)
    }
  }

  protected async extractProductionDependencyGraph(tree: NpmDependency, dependencyId: string): Promise<void> {
    if (this.productionGraph[dependencyId]) {
      return
    }

    const isDuplicateDep = this.isDuplicatedNpmDependency(tree)
    const targetTree = isDuplicateDep ? this.allDependencies.get(dependencyId) : tree

    // Initialize with empty dependencies array first to mark this dependency as "in progress"
    // After initialization, if there are libraries with the same name+version later, they will not be searched recursively again
    // This will prevents infinite loops when circular dependencies are encountered.
    this.productionGraph[dependencyId] = { dependencies: [] }

    const collectedDependencies: string[] = []
    if (targetTree?.dependencies) {
      for (const packageName in targetTree.dependencies) {
        // Check against matching _dependencies
        if (!this.isProdDependency(packageName, targetTree)) {
          continue
        }
        const dependency = targetTree.dependencies[packageName]
        // Match first version's empty check
        if (Object.keys(dependency).length === 0) {
          continue
        }
        // the key as listed: a graph id is `${key}@${version}`, and the name read back from it ends at its first "@" after a scope
        assertValidDependencyName(packageName, targetTree.path)
        const { id: childDependencyId, pkgOverride } = this.normalizePackageVersion(packageName, dependency)
        await this.extractProductionDependencyGraph(pkgOverride, childDependencyId)
        collectedDependencies.push(childDependencyId)
      }
    }
    this.productionGraph[dependencyId] = { dependencies: collectedDependencies }
  }

  // Check: is package already included as a prod dependency due to another package?
  // We need to check this to prevent infinite loops in case of duplicated dependencies
  // A package with only peers is a duplicate too: its full entry lists them in `dependencies`.
  private isDuplicatedNpmDependency(tree: NpmDependency): boolean {
    const { _dependencies = {}, peerDependencies = {}, dependencies = {} } = tree
    const isDuplicateDep = Object.keys({ ..._dependencies, ...peerDependencies }).length > 0 && Object.keys(dependencies).length === 0
    return isDuplicateDep
  }

  // `npm list` provides explicit list of deps in _dependencies. Its `dependencies` also hold the peer edges;
  // an installed peer is needed at runtime, while a missing one is listed without a version and is skipped.
  protected isProdDependency(packageName: string, tree: NpmDependency) {
    if (tree._dependencies?.[packageName] != null) {
      return true
    }
    return this.isCollectedPeer(packageName, tree) && tree.dependencies?.[packageName]?.version != null
  }
}
