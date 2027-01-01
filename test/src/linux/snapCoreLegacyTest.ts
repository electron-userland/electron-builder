import { execFileSync } from "child_process"
import { chmod, lstat, mkdir, readFile, readlink, writeFile } from "fs/promises"
import * as path from "path"
import { describe, vi } from "vitest"

vi.mock("app-builder-lib/src/util/electronGet", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/util/electronGet")>()
  return { ...actual, downloadBuilderToolset: vi.fn() }
})
vi.mock("app-builder-lib/src/toolsets/appimage", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/toolsets/appimage")>()
  return { ...actual, getAppImageTools: vi.fn() }
})

import { assertTemplateSnapCompressionSupported, buildCommandShContent, shellQuote, SnapCoreLegacy } from "app-builder-lib/src/targets/linux/snap/coreLegacy"
import { getAppImageTools } from "app-builder-lib/src/toolsets/appimage"
import { downloadBuilderToolset } from "app-builder-lib/src/util/electronGet"
import { getTemplatePath } from "app-builder-lib/src/util/pathManager"
import { Arch, InvalidConfigurationError, TmpDir } from "builder-util"

// Unit tests for module-level helpers exported from coreLegacy.ts and for the snap.yaml environment createDescriptor writes.
// Full snap build flows are exercised by snapTest.ts.

describe("snapCoreLegacy helpers", { concurrent: false }, () => {
  // Runs the command.sh preamble (everything between the shebang and `exec`) in `bash -e` after `snapdExpansion`, which
  // stands in for snapd expanding the snap.yaml carrier (plain `$VAR` expansion, an unset variable becomes ""), and
  // prints LD_LIBRARY_PATH and the carrier afterwards ("<unset>" when unset).
  function runPreamble(snapdExpansion: string, env: Record<string, string>) {
    const content = buildCommandShContent({ isTemplate: true, executableName: "myapp", extraAppArgs: [], setLibraryPath: true })
    const preamble = content.slice(content.indexOf("\n") + 1, content.indexOf("\nexec "))
    const script = `${snapdExpansion}\n${preamble}\nprintf '%s\\n%s' "\${LD_LIBRARY_PATH-<unset>}" "\${ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH-<unset>}"`
    const [ldLibraryPath, carrier] = execFileSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH, SNAP: "/snap/myapp/1", ...env }, encoding: "utf8" }).split("\n")
    return { ldLibraryPath, carrier }
  }

  describe("buildCommandShContent", () => {
    test("template build: desktop scripts sourced from $SNAP root", ({ expect }) => {
      const content = buildCommandShContent({ isTemplate: true, executableName: "myapp", extraAppArgs: [] })
      expect(content).toContain('"$SNAP/desktop-init.sh"')
      expect(content).toContain('"$SNAP/desktop-common.sh"')
      expect(content).toContain('"$SNAP/desktop-gnome-specific.sh"')
    })

    test("template build: executable has no app/ prefix", ({ expect }) => {
      const content = buildCommandShContent({ isTemplate: true, executableName: "myapp", extraAppArgs: [] })
      expect(content).toContain('"$SNAP/myapp"')
      expect(content).not.toContain('"$SNAP/app/myapp"')
    })

    test("no-template build: desktop scripts sourced from $SNAP root (dump plugin stages scripts/ to snap root)", ({ expect }) => {
      // The snapcraft.yaml launch-scripts part uses `plugin: dump, source: scripts` which
      // dumps stageDir/scripts/ contents directly into the snap root — so $SNAP/desktop-*.sh
      // is the correct path even for no-template builds.
      const content = buildCommandShContent({ isTemplate: false, executableName: "myapp", extraAppArgs: [] })
      expect(content).toContain('"$SNAP/desktop-init.sh"')
      expect(content).toContain('"$SNAP/desktop-common.sh"')
      expect(content).toContain('"$SNAP/desktop-gnome-specific.sh"')
    })

    test("no-template build: desktop scripts are NOT referenced with a scripts/ prefix", ({ expect }) => {
      // The scripts/ subdir is an intermediate staging dir; the dump plugin flattens it to snap root.
      const content = buildCommandShContent({ isTemplate: false, executableName: "myapp", extraAppArgs: [] })
      expect(content).not.toContain('"$SNAP/scripts/desktop-init.sh"')
      expect(content).not.toContain('"$SNAP/scripts/desktop-common.sh"')
      expect(content).not.toContain('"$SNAP/scripts/desktop-gnome-specific.sh"')
    })

    test("no-template build: executable has app/ prefix", ({ expect }) => {
      const content = buildCommandShContent({ isTemplate: false, executableName: "myapp", extraAppArgs: [] })
      expect(content).toContain('"$SNAP/app/myapp"')
    })

    test("extraAppArgs are shell-quoted and appended", ({ expect }) => {
      const content = buildCommandShContent({ isTemplate: true, executableName: "myapp", extraAppArgs: ["--no-sandbox", "--flag=it's"] })
      expect(content).toContain("'--no-sandbox'")
      expect(content).toContain("'--flag=it'\\''s'")
    })

    test("trailing $@ is always appended to forward snap args", ({ expect }) => {
      const content = buildCommandShContent({ isTemplate: true, executableName: "myapp", extraAppArgs: [] })
      expect(content).toMatch(/"\$@"\s*$/)
    })

    test("shebang is present", ({ expect }) => {
      const content = buildCommandShContent({ isTemplate: true, executableName: "myapp", extraAppArgs: [] })
      expect(content).toMatch(/^#!\/bin\/bash/)
    })

    test("full command.sh exports LD_LIBRARY_PATH from the snap.yaml carrier without empty entries and launches app/<executable>", ({ expect }) => {
      const content = buildCommandShContent({ isTemplate: false, executableName: "myapp", extraAppArgs: ["--no-sandbox"], setLibraryPath: true })
      expect(content).toBe(
        "#!/bin/bash -e\n" +
          '_ld_library_path=":$ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH:"\n' +
          "unset ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH\n" +
          'while [[ $_ld_library_path == *::* ]]; do _ld_library_path="${_ld_library_path//::/:}"; done\n' +
          '_ld_library_path="${_ld_library_path#:}"\n' +
          '_ld_library_path="${_ld_library_path%:}"\n' +
          'if [[ -n $_ld_library_path ]]; then export LD_LIBRARY_PATH="$_ld_library_path"; else unset LD_LIBRARY_PATH; fi\n' +
          "unset _ld_library_path\n" +
          `exec "$SNAP/desktop-init.sh" "$SNAP/desktop-common.sh" "$SNAP/desktop-gnome-specific.sh" "$SNAP/app/myapp" '--no-sandbox' "$@"\n`
      )
    })

    test("classic confinement: full command.sh has no LD_LIBRARY_PATH preamble", ({ expect }) => {
      // createDescriptor leaves setLibraryPath false for classic confinement
      const content = buildCommandShContent({ isTemplate: true, executableName: "myapp", extraAppArgs: [], setLibraryPath: false })
      expect(content).toBe(`#!/bin/bash -e\nexec "$SNAP/desktop-init.sh" "$SNAP/desktop-common.sh" "$SNAP/desktop-gnome-specific.sh" "$SNAP/myapp" "$@"\n`)
    })

    const callerCases: Array<[string, Record<string, string>, string]> = [
      ["set", { LD_LIBRARY_PATH: "/caller" }, "/snap/myapp/1/custom:/caller"],
      ["unset", {}, "/snap/myapp/1/custom"],
      ["empty", { LD_LIBRARY_PATH: "" }, "/snap/myapp/1/custom"],
    ]
    for (const reference of ["$LD_LIBRARY_PATH", "${LD_LIBRARY_PATH}"]) {
      for (const [label, env, expected] of callerCases) {
        test.ifNotWindows(`configured "$SNAP/custom:${reference}" with the caller's value ${label} expands without empty entries in bash`, ({ expect }) => {
          const { ldLibraryPath, carrier } = runPreamble(`export ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH="$SNAP/custom:${reference}"`, env)
          expect(ldLibraryPath).toBe(expected)
          expect(ldLibraryPath.split(":")).not.toContain("")
          expect(carrier).toBe("<unset>")
        })
      }
    }

    const expandedCases: Array<[string, string, string]> = [
      ["leading empty entry", ":/a", "/a"],
      ["empty entries in the middle", "/a::/b:::/c", "/a:/b:/c"],
      ["entries with spaces and glob characters are kept as-is", "/a b:*:/c?", "/a b:*:/c?"],
      ["only empty entries", ":::", "<unset>"],
      ["empty value", "", "<unset>"],
    ]
    for (const [label, expanded, expected] of expandedCases) {
      test.ifNotWindows(`configured LD_LIBRARY_PATH replaces the caller's value without empty entries in bash: ${label}`, ({ expect }) => {
        const { ldLibraryPath } = runPreamble("", { LD_LIBRARY_PATH: "/caller", ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH: expanded })
        expect(ldLibraryPath).toBe(expected)
      })
    }

    test.ifNotWindows("a missing carrier leaves LD_LIBRARY_PATH unset in bash", ({ expect }) => {
      expect(runPreamble("", { LD_LIBRARY_PATH: "/caller" }).ldLibraryPath).toBe("<unset>")
    })

    test("executableName with shell-safe chars is accepted", ({ expect }) => {
      expect(() => buildCommandShContent({ isTemplate: true, executableName: "my-app_v2.0", extraAppArgs: [] })).not.toThrow()
    })

    test("executableName containing $ throws InvalidConfigurationError", ({ expect }) => {
      expect(() => buildCommandShContent({ isTemplate: true, executableName: "app$evil", extraAppArgs: [] })).toThrow(/not safe in shell scripts/)
    })

    test("executableName containing backtick throws", ({ expect }) => {
      expect(() => buildCommandShContent({ isTemplate: true, executableName: "app`id`", extraAppArgs: [] })).toThrow(/not safe in shell scripts/)
    })

    test("executableName containing double-quote throws", ({ expect }) => {
      expect(() => buildCommandShContent({ isTemplate: true, executableName: 'app"name', extraAppArgs: [] })).toThrow(/not safe in shell scripts/)
    })

    test("executableName containing backslash throws", ({ expect }) => {
      expect(() => buildCommandShContent({ isTemplate: true, executableName: "app\\evil", extraAppArgs: [] })).toThrow(/not safe in shell scripts/)
    })
  })

  describe("createDescriptor LD_LIBRARY_PATH", () => {
    const snapLibDirs = "$SNAP/lib:$SNAP/usr/lib:$SNAP/lib/x86_64-linux-gnu:$SNAP/usr/lib/x86_64-linux-gnu"

    async function snapEnvironment(options: Record<string, unknown>): Promise<Record<string, string> | undefined> {
      const packager = { appInfo: { version: "1.0.0", productName: "My App" }, executableName: "myapp" }
      const helper = { getDescription: () => "My App", isElectronVersionGreaterOrEqualThan: () => true }
      const snap: any = await new SnapCoreLegacy(packager as any, helper as any, { base: "core20", ...options } as any).createDescriptor(Arch.x64)
      return snap.apps.myapp.environment
    }

    test("default: snap.yaml carries the default library path to command.sh, not in LD_LIBRARY_PATH", async ({ expect }) => {
      expect(await snapEnvironment({})).toEqual({
        PATH: "$SNAP/usr/sbin:$SNAP/usr/bin:$SNAP/sbin:$SNAP/bin:$PATH",
        SNAP_DESKTOP_RUNTIME: "$SNAP/gnome-platform",
        ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH: `$SNAP_LIBRARY_PATH:${snapLibDirs}:$LD_LIBRARY_PATH:${snapLibDirs}`,
      })
    })

    test("configured: snap.yaml carries the configured LD_LIBRARY_PATH to command.sh in place of the default", async ({ expect }) => {
      expect(await snapEnvironment({ environment: { FOO: "bar", LD_LIBRARY_PATH: "$SNAP/custom:$LD_LIBRARY_PATH" } })).toEqual({
        PATH: "$SNAP/usr/sbin:$SNAP/usr/bin:$SNAP/sbin:$SNAP/bin:$PATH",
        SNAP_DESKTOP_RUNTIME: "$SNAP/gnome-platform",
        FOO: "bar",
        ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH: "$SNAP/custom:$LD_LIBRARY_PATH",
      })
    })

    test("configured empty LD_LIBRARY_PATH is carried as is, so command.sh unsets LD_LIBRARY_PATH", async ({ expect }) => {
      const environment = await snapEnvironment({ environment: { LD_LIBRARY_PATH: "" } })
      expect(environment?.LD_LIBRARY_PATH).toBeUndefined()
      expect(environment?.ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH).toBe("")
    })

    test("classic confinement: snap.yaml has no environment", async ({ expect }) => {
      expect(await snapEnvironment({ confinement: "classic", environment: { LD_LIBRARY_PATH: "/custom" } })).toBeUndefined()
    })

    const dirs = "/snap/myapp/1/lib:/snap/myapp/1/usr/lib:/snap/myapp/1/lib/x86_64-linux-gnu:/snap/myapp/1/usr/lib/x86_64-linux-gnu"
    const defaultCases: Array<[string, Record<string, string>, string]> = [
      ["both set", { SNAP_LIBRARY_PATH: "/gl", LD_LIBRARY_PATH: "/caller" }, `/gl:${dirs}:/caller:${dirs}`],
      ["caller unset", { SNAP_LIBRARY_PATH: "/gl" }, `/gl:${dirs}:${dirs}`],
      ["caller empty", { SNAP_LIBRARY_PATH: "/gl", LD_LIBRARY_PATH: "" }, `/gl:${dirs}:${dirs}`],
      ["caller with a leading colon", { SNAP_LIBRARY_PATH: "/gl", LD_LIBRARY_PATH: ":/opt/x/lib" }, `/gl:${dirs}:/opt/x/lib:${dirs}`],
      ["caller with a doubled colon", { SNAP_LIBRARY_PATH: "/gl", LD_LIBRARY_PATH: "/a::/b" }, `/gl:${dirs}:/a:/b:${dirs}`],
      ["SNAP_LIBRARY_PATH unset", { LD_LIBRARY_PATH: "/caller" }, `${dirs}:/caller:${dirs}`],
      ["SNAP_LIBRARY_PATH with a trailing colon", { SNAP_LIBRARY_PATH: "/gl:", LD_LIBRARY_PATH: "/caller" }, `/gl:${dirs}:/caller:${dirs}`],
      ["both unset", {}, `${dirs}:${dirs}`],
    ]
    for (const [label, env, expected] of defaultCases) {
      test.ifNotWindows(`default library path reaches LD_LIBRARY_PATH in order without empty entries in bash: ${label}`, async ({ expect }) => {
        const carried = (await snapEnvironment({}))?.ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH
        const { ldLibraryPath, carrier } = runPreamble(`export ELECTRON_BUILDER_SNAP_LD_LIBRARY_PATH="${carried}"`, env)
        expect(ldLibraryPath).toBe(expected)
        expect(ldLibraryPath.split(":")).not.toContain("")
        expect(carrier).toBe("<unset>")
      })
    }
  })

  test.ifNotWindows("template build packs the desktop scripts of app-builder-lib instead of the ones in the template archive", async ({ expect, tmpDir }) => {
    const root = await tmpDir.getTempDir({ prefix: "snap-template" })
    const [templateDir, stageDir, appOutDir] = ["template", "stage", "app"].map(it => path.join(root, it))
    for (const dir of [templateDir, stageDir, appOutDir]) {
      await mkdir(dir, { recursive: true })
    }
    const scripts = ["desktop-common.sh", "desktop-gnome-specific.sh", "desktop-init.sh"]
    for (const name of [...scripts, "gnome-platform"]) {
      await writeFile(path.join(templateDir, name), "from template archive")
    }
    const mksquashfs = path.join(root, "mksquashfs")
    await writeFile(mksquashfs, `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/args"\n`)
    await chmod(mksquashfs, 0o755)
    vi.mocked(downloadBuilderToolset).mockResolvedValue(templateDir)
    vi.mocked(getAppImageTools).mockResolvedValue({ mksquashfs } as any)

    const packager = { appInfo: { version: "1.0.0", productName: "My App" }, executableName: "myapp", config: {}, packagerOptions: {}, getResource: () => Promise.resolve(null) }
    const helper = {
      getDescription: () => "My App",
      getDesktopFileName: () => "myapp",
      writeDesktopEntry: () => Promise.resolve(),
      isElectronVersionGreaterOrEqualThan: () => true,
    }
    const target = new SnapCoreLegacy(packager as any, helper as any, { base: "core20", confinement: "classic" } as any)
    const snap = await target.createDescriptor(Arch.x64)
    await target.buildSnap({ snap, appOutDir, stageDir, snapArch: Arch.x64, artifactPath: path.join(root, "out.snap") })

    const packed = (await readFile(path.join(root, "args"), "utf8")).split("\n")
    expect(packed).toContain(path.join(templateDir, "gnome-platform"))
    for (const script of scripts) {
      expect(packed.filter(it => path.basename(it) === script)).toEqual([path.join(stageDir, script)])
      expect(await readFile(path.join(stageDir, script), "utf8")).toBe(await readFile(path.join(getTemplatePath("snap"), script), "utf8"))
    }
  })

  describe("desktop-common.sh user directories", () => {
    // Runs desktop-common.sh with a `head` that rejects directories, as the uutils one of Ubuntu 26.04 does.
    async function launch(tmpDir: TmpDir, confinement: "classic" | "strict", documentsFile?: string) {
      const realHome = await tmpDir.getTempDir({ prefix: "snap-home" })
      const documents = path.join(realHome, "Documents")
      const snapUserData = path.join(realHome, "snap", "myapp", "1")
      const bin = path.join(realHome, "bin")
      const home = confinement === "classic" ? realHome : snapUserData
      for (const dir of [documents, path.join(realHome, ".config"), snapUserData, bin]) {
        await mkdir(dir, { recursive: true })
      }
      await writeFile(path.join(realHome, ".config", "user-dirs.dirs"), 'XDG_DOCUMENTS_DIR="$HOME/Documents"\n')
      await writeFile(path.join(realHome, ".config", "user-dirs.locale"), "en_US")
      if (documentsFile != null) {
        await writeFile(path.join(documents, documentsFile), "")
      }
      await writeFile(path.join(bin, "head"), '#!/bin/sh\n[ -f "$2" ]\n')
      await chmod(path.join(bin, "head"), 0o755)
      if (confinement === "strict") {
        await mkdir(path.join(snapUserData, ".config"))
        await writeFile(path.join(snapUserData, ".config", "user-dirs.dirs"), 'XDG_DOCUMENTS_DIR="$HOME/Documents"\n')
      }

      const stdout = execFileSync("bash", ["-e", path.join(getTemplatePath("snap"), "desktop-common.sh"), "echo", "started"], {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: home,
          REALHOME: realHome,
          SNAP: path.join(realHome, "snap-root"),
          SNAP_USER_DATA: snapUserData,
          SNAP_USER_COMMON: path.join(realHome, "snap", "myapp", "common"),
          SNAP_DESKTOP_COMPONENTS_NEED_UPDATE: confinement === "classic" ? "true" : "false",
          SNAP_DESKTOP_ARCH_TRIPLET: "x86_64-linux-gnu",
        },
        encoding: "utf8",
      })
      return { stdout, documents, homeDocuments: path.join(home, "Documents") }
    }

    // https://github.com/electron-userland/electron-builder/issues/9996
    test.ifLinux("classic confinement: launches with a non-empty user directory", async ({ expect, tmpDir }) => {
      const { stdout } = await launch(tmpDir, "classic", "file.txt")
      expect(stdout).toContain("started")
    })

    test.ifLinux("classic confinement: keeps an empty user directory", async ({ expect, tmpDir }) => {
      const { documents } = await launch(tmpDir, "classic")
      expect((await lstat(documents)).isDirectory()).toBe(true)
    })

    test.ifLinux("strict confinement: links the user directory into the snap home", async ({ expect, tmpDir }) => {
      const { stdout, documents, homeDocuments } = await launch(tmpDir, "strict", "file.txt")
      expect(stdout).toContain("started")
      expect(await readlink(homeDocuments)).toBe(documents)
    })
  })

  describe("shellQuote", () => {
    test("wraps a plain argument in single quotes", ({ expect }) => {
      expect(shellQuote("--no-sandbox")).toBe("'--no-sandbox'")
    })

    test("wraps an argument containing spaces so it is treated as one word", ({ expect }) => {
      expect(shellQuote("hello world")).toBe("'hello world'")
    })

    test("escapes embedded single quotes using the '\\'' sequence", ({ expect }) => {
      expect(shellQuote("it's")).toBe("'it'\\''s'")
    })

    test("multiple embedded single quotes are each escaped independently", ({ expect }) => {
      expect(shellQuote("a'b'c")).toBe("'a'\\''b'\\''c'")
    })

    test("dollar signs are rendered literal (no variable expansion risk)", ({ expect }) => {
      // Inside single quotes the shell treats $ as literal
      expect(shellQuote("--flag=$(evil)")).toBe("'--flag=$(evil)'")
    })

    test("backticks are rendered literal inside single quotes", ({ expect }) => {
      expect(shellQuote("`id`")).toBe("'`id`'")
    })

    test("empty string produces empty single-quoted string", ({ expect }) => {
      expect(shellQuote("")).toBe("''")
    })

    test("flag=value with embedded single quote escapes correctly", ({ expect }) => {
      // Input: --title=app's → single-quote in value is escaped as '\''
      expect(shellQuote("--title=app's")).toBe("'--title=app'\\''s'")
    })
  })

  describe("assertTemplateSnapCompressionSupported", () => {
    test('lzo with toolsets.appimage "0.0.0" throws InvalidConfigurationError naming the fix', ({ expect }) => {
      const call = () => assertTemplateSnapCompressionSupported("0.0.0", "lzo")
      expect(call).toThrow(InvalidConfigurationError)
      expect(call).toThrow(/toolsets\.appimage "0\.0\.0"/)
      expect(call).toThrow(/Set toolsets\.appimage to "latest"/)
    })

    test('xz with toolsets.appimage "0.0.0" is accepted', ({ expect }) => {
      expect(() => assertTemplateSnapCompressionSupported("0.0.0", "xz")).not.toThrow()
    })

    test.for([
      ["unset", undefined],
      ["latest", "latest"],
      ["1.0.3", "1.0.3"],
      ["1.1.0", "1.1.0"],
    ] as const)("lzo with toolsets.appimage %s is accepted", ([_label, toolset], { expect }) => {
      expect(() => assertTemplateSnapCompressionSupported(toolset, "lzo")).not.toThrow()
    })

    test("lzo with a custom toolsets.appimage bundle is accepted", ({ expect }) => {
      expect(() => assertTemplateSnapCompressionSupported({ url: "file:///custom/appimage", checksum: "abc" }, "lzo")).not.toThrow()
    })
  })
})
