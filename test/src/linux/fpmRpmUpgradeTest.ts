import { describe, expect, test, vi } from "vitest"

vi.mock("app-builder-lib/src/publish/PublishManager", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/publish/PublishManager")>()
  return {
    ...actual,
    getPackAppUpdatePublishConfiguration: async () => null,
  }
})

import { Platform } from "app-builder-lib"
import FpmTarget from "app-builder-lib/src/targets/linux/FpmTarget"
import { Arch, TmpDir } from "builder-util"
import { execFileSync } from "child_process"
import { lstatSync, readlinkSync } from "fs"
import { mkdir, readFile, rm, writeFile } from "fs/promises"
import * as path from "path"

const PRODUCT = "O'Brien App"
const TEMPLATES = path.join(__dirname, "../../../packages/app-builder-lib/templates/linux")

/** The command line fpm would get from FpmTarget.build, without running fpm. */
async function fpmArgsFor(tmpDir: TmpDir, target: string, options: Record<string, unknown> = {}, executableName = "brien"): Promise<Array<string>> {
  const root = await tmpDir.createTempDir()
  let captured: Array<string> = []
  const packager: any = {
    config: {},
    platform: Platform.LINUX,
    platformOptions: {},
    projectDir: root,
    tempDirManager: tmpDir,
    executableName,
    metadata: { author: { name: "Test", email: "test@example.com" } },
    appInfo: {
      sanitizedProductName: PRODUCT,
      productFilename: PRODUCT,
      linuxPackageName: "brien",
      computePackageUrl: async () => "https://example.com",
    },
    packagerOptions: {
      effectiveOptionComputed: async ([args]: [Array<string>]) => {
        captured = args
        return true
      },
    },
    pendingPackWork: new Map(),
    getOptionsForTarget: () => options,
    expandArtifactNamePattern: () => "artifact",
    getResourcesDir: (appOutDir: string) => path.join(appOutDir, "resources"),
    getPackTargets: () => undefined,
    emitArtifactBuildStarted: async () => {},
  }
  const helper: any = {
    icons: Promise.resolve([]),
    mimeTypeFiles: Promise.resolve(null),
    getDescription: () => "description",
    getSanitizedVersion: () => "1.0.0",
    getDesktopFileName: () => "brien",
    writeDesktopEntry: async () => "brien.desktop",
  }
  const appOutDir = path.join(root, "linux-unpacked")
  await mkdir(path.join(appOutDir, "resources"), { recursive: true })
  await new FpmTarget(target, packager, helper, root).build(appOutDir, Arch.x64)
  return captured
}

const argOf = (args: Array<string>, name: string) => args[args.indexOf(name) + 1]
const template = (name: string) =>
  readFile(path.join(TEMPLATES, name), "utf8").then(it => it.replaceAll("${executable}", "brien").replaceAll("${sanitizedProductName}", "O'\\''Brien App"))

describe("FpmTarget rpm maintainer scripts (#7326)", () => {
  test("the default after-install script also runs at the end of an rpm transaction", async ({ tmpDir }) => {
    const args = await fpmArgsFor(tmpDir, "rpm")
    expect(args.filter(it => it === "--rpm-posttrans")).toHaveLength(1)
    expect(argOf(args, "--rpm-posttrans")).toBe(argOf(args, "--after-install"))
  })

  test("--rpm-posttrans of the fpm option comes last, so it wins", async ({ tmpDir }) => {
    const args = await fpmArgsFor(tmpDir, "rpm", {
      fpm: ["--rpm-posttrans", "user.sh"],
    })
    expect(args[args.lastIndexOf("--rpm-posttrans") + 1]).toBe("user.sh")
  })

  test("custom scripts are packaged as they are and a custom after-install script is not run twice", async ({ tmpDir }) => {
    const script = await tmpDir.getTempFile({ suffix: ".sh" })
    await writeFile(script, "#!/bin/bash\necho custom\n")
    const args = await fpmArgsFor(tmpDir, "rpm", {
      afterInstall: script,
      afterRemove: script,
    })
    expect(args).not.toContain("--rpm-posttrans")
    for (const name of ["--after-install", "--after-remove"]) {
      expect(await readFile(argOf(args, name), "utf8")).toBe("#!/bin/bash\necho custom\n")
    }
  })

  test("the default after-install script does not run when the fpm option replaces it", async ({ tmpDir }) => {
    for (const fpm of [["--after-install=user.sh"], ["--after-install", "user.sh"], ["--post-install=user.sh"]]) {
      expect(await fpmArgsFor(tmpDir, "rpm", { fpm })).not.toContain("--rpm-posttrans")
    }
    // other script flags do not replace it
    expect(await fpmArgsFor(tmpDir, "rpm", { fpm: ["--after-remove=user.sh"] })).toContain("--rpm-posttrans")
  })

  test("deb, pacman and other targets get the plain templates", async ({ tmpDir }) => {
    for (const target of ["deb", "pacman", "freebsd"]) {
      const args = await fpmArgsFor(tmpDir, target)
      expect(args).not.toContain("--rpm-posttrans")
      expect(await readFile(argOf(args, "--after-install"), "utf8")).toBe(await template("after-install.tpl"))
      expect(await readFile(argOf(args, "--after-remove"), "utf8")).toBe(await template("after-remove.tpl"))
    }
  })
})

describe.runIf(process.platform === "linux")("rpm transactions with the default scripts (#7326)", () => {
  /** A private root for the scripts: no update-alternatives, an AppArmor that accepts everything, and no change to the databases of the host. */
  async function createRoot(tmpDir: TmpDir) {
    const root = await tmpDir.createTempDir()
    const appDir = path.join(root, "opt", PRODUCT)
    const bin = path.join(root, "tools")
    for (const dir of [path.join(appDir, "resources"), bin, path.join(root, "usr/bin"), path.join(root, "etc/apparmor.d")]) {
      await mkdir(dir, { recursive: true })
    }
    for (const tool of ["apparmor_status", "apparmor_parser", "update-mime-database", "update-desktop-database"]) {
      await writeFile(path.join(bin, tool), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      })
    }
    await writeFile(path.join(appDir, "chrome-sandbox"), "")
    await writeFile(path.join(appDir, "resources", "apparmor-profile"), "profile")

    const linkOf = (executable: string) => path.join(root, "usr/bin", executable)
    const profileOf = (executable: string) => path.join(root, "etc/apparmor.d", executable)
    const exists = (file: string) => lstatSync(file, { throwIfNoEntry: false }) != null
    return {
      ship: (executable: string) => writeFile(path.join(appDir, executable), ""),
      erase: (executable: string) => rm(path.join(appDir, executable)),
      // rpm passes the number of versions that stay installed
      run: (script: string, installCount: number) => {
        const hideAlternatives = `type() { [ "$1" != update-alternatives ] && builtin type "$@"; }\n`
        const sandboxed = script.replace(/'\/(opt|usr|etc)\//g, `'${root}/$1/`)
        execFileSync("bash", ["-c", hideAlternatives + sandboxed, "scriptlet", String(installCount)], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
      },
      installed: (executable: string) => ({
        link: exists(linkOf(executable)) && readlinkSync(linkOf(executable)) === path.join(appDir, executable),
        profile: exists(profileOf(executable)),
      }),
    }
  }

  async function scriptsOf(tmpDir: TmpDir, executable?: string) {
    const args = await fpmArgsFor(tmpDir, "rpm", {}, executable)
    const [post, postun, posttrans] = await Promise.all(["--after-install", "--after-remove", "--rpm-posttrans"].map(it => readFile(argOf(args, it), "utf8")))
    return { post, postun, posttrans }
  }

  const INSTALLED = { link: true, profile: true }
  const REMOVED = { link: false, profile: false }

  test("upgrades between fixed versions keep the link and profile, removal deletes them", async ({ tmpDir }) => {
    const root = await createRoot(tmpDir)
    const { post, postun } = await scriptsOf(tmpDir)
    await root.ship("brien")
    root.run(post, 1)
    root.run(post, 2)
    // without the posttrans, which a custom after-install script does not get
    root.run(postun, 1)
    expect(root.installed("brien")).toEqual(INSTALLED)

    await root.erase("brien")
    root.run(postun, 0)
    expect(root.installed("brien")).toEqual(REMOVED)
  })

  test("the upgrade from a released version, whose after-remove script has no check, keeps the link and profile", async ({ tmpDir }) => {
    const root = await createRoot(tmpDir)
    const { post, posttrans } = await scriptsOf(tmpDir)
    await root.ship("brien")
    root.run(post, 2)
    root.run(await template("after-remove.tpl"), 1)
    expect(root.installed("brien")).toEqual(REMOVED)
    root.run(posttrans, 0)
    expect(root.installed("brien")).toEqual(INSTALLED)
  })

  test("an upgrade that renames the executable removes the old link and profile", async ({ tmpDir }) => {
    const root = await createRoot(tmpDir)
    const oldVersion = await scriptsOf(tmpDir, "old-brien")
    const newVersion = await scriptsOf(tmpDir)
    await root.ship("old-brien")
    root.run(oldVersion.post, 1)
    expect(root.installed("old-brien")).toEqual(INSTALLED)

    await root.ship("brien")
    root.run(newVersion.post, 2)
    await root.erase("old-brien")
    root.run(oldVersion.postun, 1)
    root.run(newVersion.posttrans, 0)
    expect(root.installed("old-brien")).toEqual(REMOVED)
    expect(root.installed("brien")).toEqual(INSTALLED)
  })
})
