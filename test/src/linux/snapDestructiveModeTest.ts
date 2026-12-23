import { isSnapDestructiveMode } from "app-builder-lib/src/util/flags"
import { describe, test, vi } from "vitest"

describe("SNAP_DESTRUCTIVE_MODE", () => {
  test.for(["true", " true "])("%j runs a legacy snap build in destructive mode", (value, { expect }) => {
    vi.stubEnv("SNAP_DESTRUCTIVE_MODE", value)
    expect(isSnapDestructiveMode()).toBe(true)
  })

  test.for(["", "  ", "1", "false"])("%j does not", (value, { expect }) => {
    vi.stubEnv("SNAP_DESTRUCTIVE_MODE", value)
    expect(isSnapDestructiveMode()).toBe(false)
  })

  test("unset does not", ({ expect }) => {
    vi.stubEnv("SNAP_DESTRUCTIVE_MODE", undefined)
    expect(isSnapDestructiveMode()).toBe(false)
  })
})
