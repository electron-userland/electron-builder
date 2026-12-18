import { execFileSync } from "child_process"
import { vi } from "vitest"
import { detectInstalled, isVersionAtLeast, parseDetectionState, parseDetectionVersion, queryDetectionState } from "../helpers/windowsDetection"

// the PowerShell run that reads the file version and the registry values
vi.mock("child_process", async importOriginal => ({ ...(await importOriginal<typeof import("child_process")>()), execFileSync: vi.fn() }))

// The detection helpers of nsisSystemInstall.e2e.ts with PowerShell mocked, so they run on every OS.

describe("windows detection helpers", () => {
  test("parseDetectionState accepts strings and nulls", ({ expect }) => {
    expect(parseDetectionState('\uFEFF{"fileVersion":"1.0.0.0","registryValue64":"1.0.0","registryValue32":null}\r\n')).toEqual({
      fileVersion: "1.0.0.0",
      registryValue64: "1.0.0",
      registryValue32: null,
    })
  })

  test("parseDetectionState rejects another shape", ({ expect }) => {
    expect(() => parseDetectionState("null")).toThrow("Unexpected detection state")
    expect(() => parseDetectionState('{"fileVersion":1,"registryValue64":null,"registryValue32":null}')).toThrow("Unexpected detection state")
    // a missing field is not a missing value: the script always prints all three
    expect(() => parseDetectionState('{"fileVersion":null,"registryValue64":null}')).toThrow("Unexpected detection state")
  })

  test("parseDetectionVersion pads to four fields and rejects what a version rule cannot compare", ({ expect }) => {
    expect(parseDetectionVersion("1.2")).toEqual([1, 2, 0, 0])
    expect(parseDetectionVersion("1.2.3.4")).toEqual([1, 2, 3, 4])
    expect(parseDetectionVersion("1.2.0-beta.1")).toBeNull()
    expect(parseDetectionVersion("1.2.3.4.5")).toBeNull()
    expect(parseDetectionVersion("")).toBeNull()
  })

  test("isVersionAtLeast compares field by field, numerically", ({ expect }) => {
    expect(isVersionAtLeast("1.0.0.0", "1.0.0")).toBe(true)
    expect(isVersionAtLeast("1.0.1", "1.0.0")).toBe(true)
    expect(isVersionAtLeast("1.10.0", "1.9.0")).toBe(true)
    expect(isVersionAtLeast("1.0.0", "1.0.1")).toBe(false)
    expect(isVersionAtLeast("0.9.9.9", "1.0.0")).toBe(false)
  })

  test("isVersionAtLeast does not detect a missing value or a prerelease version", ({ expect }) => {
    expect(isVersionAtLeast(null, "1.0.0")).toBe(false)
    expect(isVersionAtLeast("1.2.0-beta.1", "1.0.0")).toBe(false)
    expect(() => isVersionAtLeast("1.0.0", "latest")).toThrow("Not a version a detection rule can compare: latest")
  })

  test("detectInstalled evaluates the file rule and the registry rule in both views", ({ expect }) => {
    const state = { fileVersion: "1.0.0.0", registryValue64: "1.0.0", registryValue32: null }
    expect(detectInstalled(state, "1.0.0")).toEqual({ file: true, registry: true, registry32BitApp: false })
    expect(detectInstalled(state, "1.0.1")).toEqual({ file: false, registry: false, registry32BitApp: false })
  })

  test("queryDetectionState passes the query to PowerShell in the environment", ({ expect }) => {
    vi.mocked(execFileSync).mockReturnValueOnce('{"fileVersion":null,"registryValue64":"2.0.0","registryValue32":"2.0.0"}')
    const state = queryDetectionState({ file: "C:\\Program Files\\A b\\A b.exe", registryKey: "SOFTWARE\\Key", registryValue: "DisplayVersion" })
    expect(state).toEqual({ fileVersion: null, registryValue64: "2.0.0", registryValue32: "2.0.0" })
    const [file, args, options] = vi.mocked(execFileSync).mock.calls[0] as unknown as [string, Array<string>, { env: NodeJS.ProcessEnv }]
    expect(file).toBe("powershell.exe")
    expect(args).toContain("-EncodedCommand")
    expect(options.env).toMatchObject({ EB_DETECT_FILE: "C:\\Program Files\\A b\\A b.exe", EB_DETECT_KEY: "SOFTWARE\\Key", EB_DETECT_VALUE: "DisplayVersion" })
  })
})
