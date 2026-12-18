import { exec, Executables, log } from "builder-util"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { afterEach, beforeEach, vi } from "vitest"
import { parsePlistFile, PlistObject, savePlistFile } from "app-builder-lib/src/util/mac/plist.js"

// pkgbuild only exists on macOS: the stub writes what `pkgbuild --analyze` produces, so these tests run on every host
vi.mock("builder-util", async importOriginal => {
  const actual = await importOriginal<typeof import("builder-util")>()
  return { ...actual, exec: vi.fn() }
})

beforeEach(() => {
  vi.spyOn(Executables, "resolve").mockImplementation(name => `/usr/bin/${name}`)
  vi.mocked(exec).mockReset()
  vi.mocked(exec).mockImplementation(async (_file, args) => {
    // `pkgbuild --analyze --root <root> <plist>` writes the component plist template
    if (args?.[0] === "--analyze") {
      await savePlistFile(args[args.length - 1], [{ RootRelativeBundlePath: "My.app", BundleIsRelocatable: true }])
    }
    return ""
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function buildComponentPlist(outDir: string, scripts: Array<string>): Promise<{ bundle: PlistObject; pkgbuildArgs: Array<string> }> {
  // fresh module per call: the migration warning is once per process
  const { PkgTarget } = await import("app-builder-lib/src/targets/mac/pkg.js")
  const buildResourcesDir = path.join(outDir, "build")
  const scriptsDir = path.join(buildResourcesDir, "pkg-scripts")
  await mkdir(scriptsDir, { recursive: true })
  for (const name of scripts) {
    await writeFile(path.join(scriptsDir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  }
  const packager: any = {
    appInfo: { id: "com.example.app", version: "1.0.0" },
    buildResourcesDir,
    getOptionsForTarget: () => ({}),
  }
  const target: any = new PkgTarget(packager, outDir)
  const plistFile = path.join(outDir, "component.plist")
  await target.buildComponentPackage(path.join(outDir, "root", "My.app"), plistFile, path.join(outDir, "out.pkg"))

  const build = vi.mocked(exec).mock.calls.find(call => call[1]?.[0] === "--root")
  const pkgbuildArgs = build?.[1] ?? []
  const [bundle] = await parsePlistFile<Array<PlistObject>>(plistFile)
  return { bundle, pkgbuildArgs }
}

describe("pkg bundle scripts in the component plist", () => {
  test("postinstall is run by pkgbuild --scripts as the package script, not also registered as the bundle script", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "pkg-scripts" })
    const { bundle, pkgbuildArgs } = await buildComponentPlist(outDir, ["postinstall"])
    expect(bundle.BundlePostInstallScriptPath).toBeUndefined()
    expect(bundle.BundlePreInstallScriptPath).toBeUndefined()
    expect(pkgbuildArgs).toContain("--scripts")
  })

  test("preinstall is run by pkgbuild --scripts as the package script, not also registered as the bundle script", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "pkg-scripts" })
    const { bundle } = await buildComponentPlist(outDir, ["preinstall"])
    expect(bundle.BundlePreInstallScriptPath).toBeUndefined()
    expect(bundle.BundlePostInstallScriptPath).toBeUndefined()
  })

  test("postinstall.sh and preinstall.sh are registered as the bundle scripts", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "pkg-scripts" })
    const { bundle } = await buildComponentPlist(outDir, ["postinstall.sh", "preinstall.sh"])
    expect(bundle.BundlePostInstallScriptPath).toBe("postinstall.sh")
    expect(bundle.BundlePreInstallScriptPath).toBe("preinstall.sh")
  })

  test("a package script and a bundle script of the same phase are both kept", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "pkg-scripts" })
    const { bundle } = await buildComponentPlist(outDir, ["postinstall", "postinstall.sh"])
    expect(bundle.BundlePostInstallScriptPath).toBe("postinstall.sh")
  })

  test("a helper whose name contains the word is not registered", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "pkg-scripts" })
    const { bundle } = await buildComponentPlist(outDir, ["my-postinstall-helper", "preinstall-lib.sh", "postinstall.d.sh"])
    expect(bundle.BundlePostInstallScriptPath).toBeUndefined()
    expect(bundle.BundlePreInstallScriptPath).toBeUndefined()
  })

  test("a helper whose name contains the word does not take the bundle script's place", async ({ expect, tmpDir }) => {
    const outDir = await tmpDir.getTempDir({ prefix: "pkg-scripts" })
    // sorted after postinstall.sh; v26 registered whichever matching name came last
    const { bundle } = await buildComponentPlist(outDir, ["postinstall.sh", "postinstall_helper"])
    expect(bundle.BundlePostInstallScriptPath).toBe("postinstall.sh")
  })

  test("of two bundle scripts for one phase, the last in sorted order is registered, with a warning", async ({ expect, tmpDir }) => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    const { bundle } = await buildComponentPlist(await tmpDir.getTempDir({ prefix: "pkg-scripts" }), ["postinstall.bak", "postinstall.sh"])
    expect(bundle.BundlePostInstallScriptPath).toBe("postinstall.sh")
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ phase: "postinstall", registered: "postinstall.sh" }), expect.any(String))
  })

  test("the registered bundle script does not depend on the directory listing order", async ({ expect }) => {
    const { PkgTarget } = await import("app-builder-lib/src/targets/mac/pkg.js")
    vi.spyOn(log, "warn").mockImplementation(() => undefined)
    const target: any = new PkgTarget({ appInfo: {}, buildResourcesDir: "", getOptionsForTarget: () => ({}) } as any, "")
    const packageInfo: any = {}
    target.registerBundleScripts(packageInfo, ["postinstall.sh", "postinstall.bak"])
    expect(packageInfo.BundlePostInstallScriptPath).toBe("postinstall.sh")
  })

  test("the migration warning is logged once per process, and not for a setup that keeps its behavior", async ({ expect, tmpDir }) => {
    vi.resetModules()
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    // the pkg module is re-imported after resetModules, so the warning flag starts unset
    await buildComponentPlist(await tmpDir.getTempDir({ prefix: "pkg-scripts" }), ["postinstall.sh"])
    // v26 registered postinstall.sh here too, and pkgbuild ran postinstall as the package script
    await buildComponentPlist(await tmpDir.getTempDir({ prefix: "pkg-scripts" }), ["postinstall", "postinstall.sh", "preinstall.sh"])
    expect(warn).not.toHaveBeenCalled()
    await buildComponentPlist(await tmpDir.getTempDir({ prefix: "pkg-scripts" }), ["postinstall"])
    await buildComponentPlist(await tmpDir.getTempDir({ prefix: "pkg-scripts" }), ["my-postinstall-helper"])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toContain("(postinstall) now run once")
  })

  test("the migration warning names the file v26 registered once, and separates it from the package scripts", async ({ expect, tmpDir }) => {
    vi.resetModules()
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    // v26 counted a name containing both words as the preinstall script only
    await buildComponentPlist(await tmpDir.getTempDir({ prefix: "pkg-scripts" }), ["postinstall", "preinstall-postinstall-x"])
    expect(warn).toHaveBeenCalledTimes(1)
    const message = warn.mock.calls[0][1]
    expect(message).toContain("(postinstall) now run once")
    expect(message).toContain("script (preinstall-postinstall-x)")
  })
})
