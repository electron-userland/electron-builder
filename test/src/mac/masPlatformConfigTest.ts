import { Configuration, MacPackager, Platform } from "app-builder-lib"
import { describe, test } from "vitest"

// just enough of a MacPackager for getPlatformConfig and applyCommonInfo: `config.mac` is its platform options, as in a build
function packagerWith(config: Configuration): MacPackager {
  const packager = Object.create(MacPackager.prototype)
  packager.platform = Platform.MAC
  packager.platformSpecificBuildOptions = config.mac
  packager.info = { config }
  packager.appInfo = { productFilename: "Acme", productName: "Acme", version: "1.0.0", buildVersion: "1.0.0", copyright: "Copyright © 2026 Acme" }
  packager.getIconPath = () => Promise.resolve(null)
  return packager
}

const macSign = { identity: "Developer ID Application: Acme (TEAM123456)", hardenedRuntime: true, entitlements: "build/entitlements.mac.plist" }
const masSign = {
  identity: "Apple Distribution: Acme (TEAM123456)",
  hardenedRuntime: false,
  entitlements: "build/entitlements.mas.plist",
  provisioningProfile: "build/distribution.provisionprofile",
  type: "distribution",
} as const

describe("getPlatformConfig of the Mac App Store flavors", () => {
  test("mas.sign is merged into a copy of mac.sign, so the macOS app built after the mas one is signed with mac.sign", ({ expect }) => {
    const config: Configuration = { mac: { target: ["mas", "dmg", "zip"], sign: { ...macSign } }, mas: { sign: { ...masSign } } }
    const macSignBefore = structuredClone(config.mac?.sign)
    const packager = packagerWith(config)
    // pack() builds the mas targets first
    expect(packager.getPlatformConfig("mas").config.sign).toEqual({ ...macSign, ...masSign })
    expect(packager.getPlatformConfig("mas-dev").config.sign).toEqual({ ...macSign, ...masSign })
    expect(config.mac?.sign).toEqual(macSignBefore)
    expect(packager.getPlatformConfig("mac").config.sign).toEqual(macSign)
    expect(config.mas?.sign).toEqual(masSign)
  })

  test("without mas.sign, the mas flavors take a copy of mac.sign, and mac.sign keeps its values", ({ expect }) => {
    const config: Configuration = { mac: { target: ["mas", "dmg"], sign: { ...macSign } } }
    const packager = packagerWith(config)
    expect(packager.getPlatformConfig("mas").config.sign).toEqual(macSign)
    expect(packager.getPlatformConfig("mas").config.sign).not.toBe(config.mac?.sign)
    expect(packager.getPlatformConfig("mas-dev").config.sign).toEqual(macSign)
    expect(config.mac?.sign).toEqual(macSign)
  })

  test("masDev.sign is merged into a copy of mas.sign, so a mas app built after a mas-dev one is signed with mas.sign", ({ expect }) => {
    const masDevSign = { type: "development", provisioningProfile: "build/development.provisionprofile" } as const
    const config: Configuration = { mac: { target: ["mas-dev", "mas"] }, mas: { sign: { ...masSign } }, masDev: { sign: { ...masDevSign } } }
    const packager = packagerWith(config)
    expect(packager.getPlatformConfig("mas-dev").config.sign).toEqual({ ...masSign, ...masDevSign })
    expect(packager.getPlatformConfig("mas").config.sign).toEqual(masSign)
    expect(config.mas?.sign).toEqual(masSign)
  })

  test("a custom signing function replaces the sign before it, and a sign after it replaces the function", ({ expect }) => {
    const macSigner = () => Promise.resolve()
    const masSigner = () => Promise.resolve()
    const masDevSign = { type: "development", provisioningProfile: "build/development.provisionprofile" } as const
    const config: Configuration = { mac: { target: ["mas", "mas-dev", "dmg"], sign: macSigner }, mas: { sign: { ...masSign } }, masDev: { sign: { ...masDevSign } } }
    const packager = packagerWith(config)
    expect(packager.getPlatformConfig("mas").config.sign).toEqual(masSign)
    expect(packager.getPlatformConfig("mas-dev").config.sign).toEqual({ ...masSign, ...masDevSign })
    expect(Object.keys(macSigner)).toEqual([])
    expect(packager.getPlatformConfig("mac").config.sign).toBe(macSigner)

    const masConfig: Configuration = { mac: { sign: { ...macSign } }, mas: { sign: masSigner }, masDev: { sign: { ...masDevSign } } }
    const masPackager = packagerWith(masConfig)
    expect(masPackager.getPlatformConfig("mas").config.sign).toBe(masSigner)
    expect(masPackager.getPlatformConfig("mas-dev").config.sign).toEqual(masDevSign)
    expect(Object.keys(masSigner)).toEqual([])
    expect(masConfig.mac?.sign).toEqual(macSign)

    const inheritedPackager = packagerWith({ mac: { sign: macSigner }, mas: { category: "public.app-category.productivity" } })
    expect(inheritedPackager.getPlatformConfig("mas").config.sign).toBe(macSigner)
  })
})

describe("applyCommonInfo of the Mac App Store flavors", () => {
  test("the mas and mas-dev apps take extendInfo from the mac → mas (→ masDev) cascade, the macOS app built after them from mac.extendInfo", async ({ expect }) => {
    const config: Configuration = {
      mac: { target: ["mas-dev", "mas", "dmg"], extendInfo: { NSCameraUsageDescription: "Scans receipts" } },
      mas: { extendInfo: { ITSAppUsesNonExemptEncryption: false } },
      masDev: { extendInfo: { NSMicrophoneUsageDescription: "Records voice memos" } },
    }
    const packager = packagerWith(config)
    // pack() builds the mas targets first
    const masDevInfo: Record<string, unknown> = {}
    await packager.applyCommonInfo(masDevInfo, "/out/mas-dev/Acme.app/Contents", packager.getPlatformConfig("mas-dev").config)
    const masInfo: Record<string, unknown> = {}
    await packager.applyCommonInfo(masInfo, "/out/mas/Acme.app/Contents", packager.getPlatformConfig("mas").config)
    const macInfo: Record<string, unknown> = {}
    await packager.applyCommonInfo(macInfo, "/out/mac/Acme.app/Contents", packager.getPlatformConfig("mac").config)

    expect(masDevInfo).toMatchObject({ NSCameraUsageDescription: "Scans receipts", ITSAppUsesNonExemptEncryption: false, NSMicrophoneUsageDescription: "Records voice memos" })
    expect(masInfo).toMatchObject({ NSCameraUsageDescription: "Scans receipts", ITSAppUsesNonExemptEncryption: false })
    expect(masInfo).not.toHaveProperty("NSMicrophoneUsageDescription")
    expect(macInfo).toMatchObject({ NSCameraUsageDescription: "Scans receipts" })
    expect(macInfo).not.toHaveProperty("ITSAppUsesNonExemptEncryption")
    expect(macInfo).not.toHaveProperty("NSMicrophoneUsageDescription")
  })

  // the Info.plist comparison with electron-builder 26 leaves out a mac.extendInfo that is not an object: the build completes, and mac.extendInfo keeps its value
  test.for([
    ["a string", "build/Info.plist"],
    ["an array", ["CFBundleName"]],
  ])("a mac.extendInfo that is %s next to a mas.extendInfo object", async ([, extendInfo], { expect }) => {
    const config: Configuration = { mac: { target: ["mas-dev"], extendInfo }, mas: { extendInfo: { ITSAppUsesNonExemptEncryption: false } }, masDev: { extendInfo: null } }
    const before = structuredClone(extendInfo)
    const packager = packagerWith(config)
    await packager.applyCommonInfo({}, "/out/mas-dev/Acme.app/Contents", packager.getPlatformConfig("mas-dev").config)
    expect(Object.keys(config.mac?.extendInfo)).toEqual(Object.keys(before))
    expect(config.mac?.extendInfo).toStrictEqual(before)
  })

  test("the mas and mas-dev apps take minimumSystemVersion, category and darkModeSupport from the cascade, the macOS app from mac", async ({ expect }) => {
    const config: Configuration = {
      mac: { target: ["mas-dev", "mas", "dmg"], minimumSystemVersion: "11.0", category: "public.app-category.productivity" },
      mas: { minimumSystemVersion: "12.0", darkModeSupport: true },
      masDev: { category: "public.app-category.developer-tools" },
    }
    const packager = packagerWith(config)
    const masDevInfo: Record<string, unknown> = {}
    await packager.applyCommonInfo(masDevInfo, "/out/mas-dev/Acme.app/Contents", packager.getPlatformConfig("mas-dev").config)
    const masInfo: Record<string, unknown> = {}
    await packager.applyCommonInfo(masInfo, "/out/mas/Acme.app/Contents", packager.getPlatformConfig("mas").config)
    const macInfo: Record<string, unknown> = {}
    await packager.applyCommonInfo(macInfo, "/out/mac/Acme.app/Contents", packager.getPlatformConfig("mac").config)

    expect(masDevInfo).toMatchObject({ LSMinimumSystemVersion: "12.0", LSApplicationCategoryType: "public.app-category.developer-tools", NSRequiresAquaSystemAppearance: false })
    expect(masInfo).toMatchObject({ LSMinimumSystemVersion: "12.0", LSApplicationCategoryType: "public.app-category.productivity", NSRequiresAquaSystemAppearance: false })
    expect(macInfo).toMatchObject({ LSMinimumSystemVersion: "11.0", LSApplicationCategoryType: "public.app-category.productivity" })
    expect(macInfo).not.toHaveProperty("NSRequiresAquaSystemAppearance")
  })
})
