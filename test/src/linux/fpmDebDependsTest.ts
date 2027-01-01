import { describe, expect, test, vi } from "vitest"

vi.mock("builder-util", async importOriginal => {
  const actual = await importOriginal<typeof import("builder-util")>()
  return { ...actual, exec: vi.fn(async () => "") }
})
vi.mock("app-builder-lib/src/toolsets/fpm", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/toolsets/fpm")>()
  return { ...actual, getFpmPath: async () => "fpm" }
})
vi.mock("app-builder-lib/src/toolsets/archive", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/toolsets/archive")>()
  return { ...actual, getArchiveToolsetBinDir: async () => "/archive/bin" }
})

import FpmTarget from "app-builder-lib/src/targets/linux/FpmTarget"
import { exec } from "builder-util"

describe("FpmTarget deb default depends (#10861)", () => {
  test("includes libasound2t64 | libasound2 in default deb depends", () => {
    const fpm: any = Object.create(FpmTarget.prototype)
    const defaults: Array<string> = fpm.getDefaultDepends("deb")
    expect(defaults).toContain("libasound2t64 | libasound2")
  })

  test("preserves libasound2t64 | libasound2 when expanding the default keyword", () => {
    const fpm: any = Object.create(FpmTarget.prototype)
    const expanded: Array<string> = fpm.expandDependsDefaults(["default", "my-extra-lib"], "deb")
    expect(expanded).toContain("libasound2t64 | libasound2")
    expect(expanded).toContain("my-extra-lib")
  })

  test("passes libasound2t64 | libasound2 as a single -d argument to fpm", async () => {
    const fpm: any = Object.create(FpmTarget.prototype)
    fpm.packager = { config: {}, buildResourcesDir: "build" }
    vi.mocked(exec).mockClear()
    const defaults: Array<string> = fpm.getDefaultDepends("deb")
    await fpm.executeFpm("deb", { target: "deb", customDepends: defaults, args: [] }, {})
    expect(exec).toHaveBeenCalledTimes(1)
    const fpmArgs = vi.mocked(exec).mock.calls[0][1] as Array<string>
    const idx = fpmArgs.indexOf("libasound2t64 | libasound2")
    expect(idx).toBeGreaterThan(0)
    expect(fpmArgs[idx - 1]).toBe("-d")
  })
})
