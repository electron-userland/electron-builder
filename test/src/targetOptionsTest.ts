import { Configuration, LinuxPackager, MacPackager, WinPackager } from "app-builder-lib"
import { clonePlainObjects } from "app-builder-lib/src/platformPackager"
import { LinuxTargetHelper } from "app-builder-lib/src/targets/linux/LinuxTargetHelper"
import { PkgTarget } from "app-builder-lib/src/targets/mac/pkg"
import { WebInstallerTarget } from "app-builder-lib/src/targets/win/nsis/WebInstallerTarget"
import { AppPackageHelper, CopyElevateHelper } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import SquirrelWindowsTarget from "electron-builder-squirrel-windows/src/SquirrelWindowsTarget"
import { describe, test } from "vitest"

// just enough of a Packager for the platform packager constructors, which take the platform options from `config.mac` /
// `config.win` as in a build; each target reads its options in its constructor, so nothing is packed
function packagerInfo(config: Configuration): any {
  return {
    config,
    metadata: { name: "TestApp", version: "1.1.0", description: "Test Application", author: { name: "Foo Bar", email: "foo@example.com" } },
    devMetadata: null,
    framework: { defaultAppIdPrefix: "com.electron." },
    onTargetsCreated: () => undefined,
  }
}

const github = { provider: "github", owner: "acme", repo: "app" } as const
const s3 = { provider: "s3", bucket: "app-updates" } as const
// a target's object options are merged over the platform's
const s3OverGithub = { provider: "s3", owner: "acme", repo: "app", bucket: "app-updates" }

describe("getOptionsForTarget", () => {
  test("pkg.publish is merged into a copy of mac.publish, so dmg, zip and the update files keep mac.publish", ({ expect }) => {
    const config: Configuration = { mac: { target: ["dmg", "zip", "pkg"], publish: { ...github } }, pkg: { publish: { ...s3 } } }
    const packager = new MacPackager(packagerInfo(config))
    const pkg = new PkgTarget(packager, "/out")
    expect(pkg.options.publish).toEqual(s3OverGithub)
    expect(config.mac?.publish).toEqual(github)
    expect(config.pkg?.publish).toEqual(s3)
  })

  test("squirrelWindows.publish is merged into a copy of win.publish, so the other win targets keep win.publish", ({ expect }) => {
    const config: Configuration = { win: { target: ["nsis", "squirrel"], publish: { ...github } }, squirrelWindows: { publish: { ...s3 } } }
    const packager = new WinPackager(packagerInfo(config))
    const squirrel = new SquirrelWindowsTarget(packager, "/out")
    expect(squirrel.options.publish).toEqual(s3OverGithub)
    expect(config.win?.publish).toEqual(github)
    expect(config.squirrelWindows?.publish).toEqual(s3)
  })

  test("snapcraft.core24.publish is merged into a copy of linux.publish, so the other linux targets keep linux.publish", ({ expect }) => {
    const config: Configuration = {
      electronVersion: "30.0.0",
      linux: { target: ["snap", "AppImage"], publish: { ...github } },
      snapcraft: { base: "core24", core24: { publish: { ...s3 } } },
    }
    const snapCore: any = new LinuxTargetHelper(new LinuxPackager(packagerInfo(config))).getSnapCore()
    expect(snapCore.options.publish).toEqual(s3OverGithub)
    expect(config.linux?.publish).toEqual(github)
    expect(config.snapcraft?.core24?.publish).toEqual(s3)
  })

  test("publish: null on the platform reaches the target options", ({ expect }) => {
    const packager = new MacPackager(packagerInfo({ mac: { publish: null } }))
    expect(new PkgTarget(packager, "/out").options.publish).toBeNull()
  })
})

describe("NsisTarget options", () => {
  test("nsisWeb.publish is merged into a copy of nsis.publish, so the nsis target keeps nsis.publish", ({ expect }) => {
    const config: Configuration = { win: { target: ["nsis", "nsis-web"] }, nsis: { publish: { ...github } }, nsisWeb: { publish: { ...s3 } } }
    const packager = new WinPackager(packagerInfo(config))
    const web = new WebInstallerTarget(packager, "/out", "nsis-web", new AppPackageHelper(new CopyElevateHelper()))
    expect(web.options.publish).toEqual(s3OverGithub)
    expect(config.nsis?.publish).toEqual(github)
    expect(config.nsisWeb?.publish).toEqual(s3)
  })
})

describe("clonePlainObjects", () => {
  test("copies plain objects, also those without a prototype, and keeps arrays, class instances and functions", ({ expect }) => {
    const value = {
      publish: { ...github },
      extendInfo: Object.assign(Object.create(null), { LSUIElement: true }),
      target: ["dmg", "zip"],
      pattern: /\.node$/,
      sign: () => Promise.resolve(),
    }
    const clone = clonePlainObjects(value)
    expect(clone).toEqual(value)
    expect(clone.publish).not.toBe(value.publish)
    expect(clone.extendInfo).not.toBe(value.extendInfo)
    expect(clone.target).toBe(value.target)
    expect(clone.pattern).toBe(value.pattern)
    expect(clone.sign).toBe(value.sign)
  })

  test("leaves out undefined values and the keys deepAssign leaves out", ({ expect }) => {
    const clone = clonePlainObjects(JSON.parse('{"publish": {"provider": "s3", "__proto__": {"bucket": "other"}, "constructor": "other"}}'))
    expect(Object.getPrototypeOf(clone.publish)).toBe(Object.prototype)
    expect(Object.keys(clone.publish)).toEqual(["provider"])
    expect(Object.keys(clonePlainObjects({ appId: "com.example.app", publish: undefined }))).toEqual(["appId"])
  })
})
