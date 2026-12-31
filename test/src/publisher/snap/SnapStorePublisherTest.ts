import { exec, Executables, InvalidConfigurationError, spawn } from "builder-util"
import { CancellationToken } from "builder-util-runtime"
import { SnapStoreOptions } from "builder-util-runtime/internal"
import { PublishContext, SnapStoreCredentialType, UploadTask } from "electron-publish"
import { afterEach, beforeEach, describe, test, vi } from "vitest"
// Import from source so Vitest's vi.mock intercepts builder-util in the same module graph
import { SnapStorePublisher, snapStoreCredentialTypes } from "../../../../packages/electron-publish/src/snapStorePublisher"

vi.mock("builder-util", async () => {
  const actual = await vi.importActual<typeof import("builder-util")>("builder-util")
  return { ...actual, exec: vi.fn(), spawn: vi.fn() }
})

function makeContext(): PublishContext {
  return { cancellationToken: new CancellationToken(), progress: null }
}

function makeTask(file = "/tmp/app_1.0.0_amd64.snap"): UploadTask {
  return { file, arch: null }
}

// tests about other behavior allow every source (snapcraft.allowedCredentials)
function makePublisher(
  channels?: SnapStoreOptions["channels"],
  cscLink?: string,
  allowedCredentials: ReadonlyArray<SnapStoreCredentialType> | null | undefined = snapStoreCredentialTypes
): SnapStorePublisher {
  return new SnapStorePublisher(makeContext(), { provider: "snapStore", channels }, { cscLink, resourcesDir: "/resources", allowedCredentials })
}

// started by absolute path, from toolsets.executables.snapcraft or its default install locations: never looked up on PATH
const SNAPCRAFT = "/snap/bin/snapcraft"

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(Executables, "resolve").mockReturnValue(SNAPCRAFT)
  // Default: snapcraft is installed at a valid version
  vi.mocked(exec).mockResolvedValue("snapcraft, version 8.4.0\n")
  vi.mocked(spawn).mockResolvedValue(undefined)
  // publishing requires store credentials; tests about other behavior get them from SNAPCRAFT_STORE_CREDENTIALS
  vi.stubEnv("SNAP_CSC_LINK", undefined)
  vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", "default-test-credentials")
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("SnapStorePublisher", { concurrent: false }, () => {
  describe("Identity", () => {
    test("providerName is snapStore", ({ expect }) => {
      expect(makePublisher().providerName).toBe("snapStore")
    })

    test("toString returns Snap Store", ({ expect }) => {
      expect(makePublisher().toString()).toBe("Snap Store")
    })
  })

  describe("checkSnapcraft — version parsing", () => {
    test("accepts edge version string (fast path)", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft, version edge")
      await expect(makePublisher().upload(makeTask())).resolves.toBeUndefined()
    })

    test("accepts modern format without comma (snapcraft 8.14.4)", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft 8.14.4")
      await expect(makePublisher().upload(makeTask())).resolves.toBeUndefined()
    })

    test("accepts old comma format (snapcraft, version 7.3.0)", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft, version 7.3.0")
      await expect(makePublisher().upload(makeTask())).resolves.toBeUndefined()
    })

    test("accepts quoted version format (snapcraft, version '7.3.0')", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft, version '7.3.0'")
      await expect(makePublisher().upload(makeTask())).resolves.toBeUndefined()
    })

    test("accepts exactly 7.0.0 (boundary)", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft, version 7.0.0")
      await expect(makePublisher().upload(makeTask())).resolves.toBeUndefined()
    })

    test("rejects version 6.9.9 with descriptive error", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft, version 6.9.9")
      await expect(makePublisher().upload(makeTask())).rejects.toThrow(/at least snapcraft 7\.0\.0 is required/)
    })

    test("error for outdated version includes the installed version string", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft, version 3.9.9")
      await expect(makePublisher().upload(makeTask())).rejects.toThrow(/snapcraft, version 3\.9\.9/)
    })

    test("throws when snapcraft is not installed", async ({ expect }) => {
      vi.mocked(exec).mockRejectedValue(new Error("ENOENT: snapcraft not found"))
      await expect(makePublisher().upload(makeTask())).rejects.toThrow(/snapcraft is not installed/)
    })

    test("install hint on macOS is brew install snapcraft", async ({ expect }) => {
      const originalPlatform = process.platform
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true })
      vi.mocked(exec).mockRejectedValue(new Error("ENOENT"))

      try {
        await expect(makePublisher().upload(makeTask())).rejects.toThrow(/brew install snapcraft/)
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true })
      }
    })

    test("install hint on Linux is sudo snap install snapcraft --classic", async ({ expect }) => {
      const originalPlatform = process.platform
      Object.defineProperty(process, "platform", { value: "linux", configurable: true })
      vi.mocked(exec).mockRejectedValue(new Error("ENOENT"))

      try {
        await expect(makePublisher().upload(makeTask())).rejects.toThrow(/sudo snap install snapcraft --classic/)
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true })
      }
    })

    test("outdated version hint on macOS is brew install snapcraft", async ({ expect }) => {
      const originalPlatform = process.platform
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true })
      vi.mocked(exec).mockResolvedValue("snapcraft, version 3.0.0")

      try {
        await expect(makePublisher().upload(makeTask())).rejects.toThrow(/brew install snapcraft/)
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true })
      }
    })
  })

  describe("upload — channel handling", () => {
    const FILE = makeTask().file
    const STDIO = { stdio: ["ignore", "inherit", "inherit"] }

    function expectSpawnCall(args: string[]) {
      return (expect: any) => {
        expect(vi.mocked(spawn)).toHaveBeenCalledWith(SNAPCRAFT, args, expect.objectContaining(STDIO))
      }
    }

    test("defaults to edge when channels is null", async ({ expect }) => {
      await makePublisher(null).upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "edge"])(expect)
    })

    test("defaults to edge when channels is undefined", async ({ expect }) => {
      await makePublisher(undefined).upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "edge"])(expect)
    })

    test("handles single string channel", async ({ expect }) => {
      await makePublisher("stable").upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "stable"])(expect)
    })

    test("handles comma-separated string channels", async ({ expect }) => {
      await makePublisher("stable,beta").upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "stable,beta"])(expect)
    })

    test("trims and removes empty comma-separated channels", async ({ expect }) => {
      await makePublisher(" stable, beta, ,edge ").upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "stable,beta,edge"])(expect)
    })

    test("empty string omits --release flag", async ({ expect }) => {
      await makePublisher("  ").upload(makeTask())
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(SNAPCRAFT, ["upload", FILE], expect.objectContaining(STDIO))
    })

    test("handles single-element array", async ({ expect }) => {
      await makePublisher(["candidate"]).upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "candidate"])(expect)
    })

    test("handles multi-element array joined as comma-separated", async ({ expect }) => {
      await makePublisher(["stable", "candidate", "beta"]).upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "stable,candidate,beta"])(expect)
    })

    test("empty array omits --release flag entirely", async ({ expect }) => {
      await makePublisher([]).upload(makeTask())
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(SNAPCRAFT, ["upload", FILE], expect.objectContaining(STDIO))
    })

    test("passes the snap file path as the second argument", async ({ expect }) => {
      const file = "/build/output/myapp_2.0.0_amd64.snap"
      await makePublisher().upload(makeTask(file))
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(SNAPCRAFT, ["upload", file, "--release", "edge"], expect.objectContaining(STDIO))
    })

    test("full command: upload <file> --release <channel>", async ({ expect }) => {
      const file = "/tmp/app.snap"
      await makePublisher("edge").upload(makeTask(file))
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(SNAPCRAFT, ["upload", file, "--release", "edge"], expect.objectContaining(STDIO))
    })

    test("supports track/risk format (2.0/beta)", async ({ expect }) => {
      await makePublisher("2.0/beta").upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "2.0/beta"])(expect)
    })

    test("supports track/risk/branch format (latest/stable/fix-123)", async ({ expect }) => {
      await makePublisher("latest/stable/fix-123").upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "latest/stable/fix-123"])(expect)
    })

    test("supports multiple complex channels as array", async ({ expect }) => {
      await makePublisher(["latest/stable", "2.0/candidate", "3.0/beta/hotfix"]).upload(makeTask())
      expectSpawnCall(["upload", FILE, "--release", "latest/stable,2.0/candidate,3.0/beta/hotfix"])(expect)
    })

    test("passes inherit stdio so snapcraft output streams to terminal", async ({ expect }) => {
      await makePublisher().upload(makeTask())
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(SNAPCRAFT, expect.any(Array), expect.objectContaining(STDIO))
    })
  })

  describe("credential injection", () => {
    const CREDS = "snapcraft-login-token-content"
    const BASE64 = Buffer.from(CREDS).toString("base64")
    const DOCS = "https://www.electron.build/docs/migration/v27-build-changes#snap-store-credentials"

    function spawnEnv(): Record<string, string | undefined> {
      return (vi.mocked(spawn).mock.calls[0][2] as any).env
    }

    async function uploadError(publisher: SnapStorePublisher): Promise<unknown> {
      return publisher.upload(makeTask()).then(
        () => null,
        (e: unknown) => e
      )
    }

    test.for<[string, null | undefined]>([
      ["not set", undefined],
      ["null", null],
    ])("snapcraft.allowedCredentials %s → InvalidConfigurationError naming the field and its sources, snapcraft not started", async ([, allowed], { expect }) => {
      const publisher = new SnapStorePublisher(makeContext(), { provider: "snapStore" }, { cscLink: BASE64, resourcesDir: "/resources", allowedCredentials: allowed })
      const error = await uploadError(publisher)
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      const message = (error as Error).message
      expect(message).toMatch(/^Publishing to the Snap Store needs snapcraft\.allowedCredentials/)
      for (const source of ["cscLink", "SNAP_CSC_LINK", "SNAPCRAFT_STORE_CREDENTIALS", "snapcraftLogin"]) {
        expect(message).toContain(source)
      }
      expect(message).toMatch(new RegExp(`See ${DOCS}$`))
      expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    })

    test.for<[string, Array<string>]>([
      ["empty", []],
      ["an unknown source", ["SNAP_CSC_LINK", "snapcraftWhoami"]],
    ])("an allowedCredentials list that is %s → InvalidConfigurationError", async ([, allowed], { expect }) => {
      const error = await uploadError(makePublisher(undefined, BASE64, allowed as Array<SnapStoreCredentialType>))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect((error as Error).message).toMatch(/^snapcraft\.allowedCredentials must list one or more of cscLink, SNAP_CSC_LINK, SNAPCRAFT_STORE_CREDENTIALS, snapcraftLogin/)
      expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    })

    test.for<[SnapStoreCredentialType, () => string | undefined]>([
      ["cscLink", () => BASE64],
      [
        "SNAP_CSC_LINK",
        () => {
          vi.stubEnv("SNAP_CSC_LINK", BASE64)
          return undefined
        },
      ],
      [
        "SNAPCRAFT_STORE_CREDENTIALS",
        () => {
          vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", ` ${CREDS}\n`)
          return undefined
        },
      ],
    ])("%s, listed and set, is passed to snapcraft as SNAPCRAFT_STORE_CREDENTIALS", async ([source, setUp], { expect }) => {
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
      const cscLink = setUp()
      await makePublisher(undefined, cscLink, [source]).upload(makeTask())
      expect(spawnEnv().SNAPCRAFT_STORE_CREDENTIALS).toBe(CREDS)
    })

    test.for<[string, SnapStoreCredentialType, () => string | undefined, Array<SnapStoreCredentialType>]>([
      ["snapcraft.cscLink", "cscLink", () => BASE64, ["SNAP_CSC_LINK", "SNAPCRAFT_STORE_CREDENTIALS", "snapcraftLogin"]],
      [
        "SNAP_CSC_LINK",
        "SNAP_CSC_LINK",
        () => {
          vi.stubEnv("SNAP_CSC_LINK", BASE64)
          return undefined
        },
        ["cscLink", "SNAPCRAFT_STORE_CREDENTIALS"],
      ],
      ["SNAPCRAFT_STORE_CREDENTIALS", "SNAPCRAFT_STORE_CREDENTIALS", () => BASE64, ["cscLink", "snapcraftLogin"]],
    ])("%s set but not listed → InvalidConfigurationError, snapcraft not started", async ([name, source, setUp, allowed], { expect }) => {
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", source === "SNAPCRAFT_STORE_CREDENTIALS" ? CREDS : undefined)
      const error = await uploadError(makePublisher(undefined, setUp(), allowed))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      const message = (error as Error).message
      expect(message).toContain(`${name} is set, but snapcraft.allowedCredentials (${JSON.stringify(allowed)}) does not list "${source}"`)
      expect(message).toMatch(new RegExp(`See ${DOCS}$`))
      expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    })

    test("snapcraftLogin listed and no credential set: snapcraft upload uses its login session, without SNAPCRAFT_STORE_CREDENTIALS", async ({ expect }) => {
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
      await makePublisher(undefined, undefined, ["snapcraftLogin"]).upload(makeTask())
      expect(spawnEnv()).not.toHaveProperty("SNAPCRAFT_STORE_CREDENTIALS")
      // publishing does not check the session with snapcraft whoami, snapcraft upload does
      expect(vi.mocked(exec).mock.calls.some(([, args]) => args?.includes("whoami") === true)).toBe(false)
    })

    test("a listed credential that is set is used before the snapcraft login session", async ({ expect }) => {
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
      vi.stubEnv("SNAP_CSC_LINK", BASE64)
      await makePublisher(undefined, undefined, ["snapcraftLogin", "SNAP_CSC_LINK"]).upload(makeTask())
      expect(spawnEnv().SNAPCRAFT_STORE_CREDENTIALS).toBe(CREDS)
    })

    test("no listed source set, and snapcraftLogin not listed → InvalidConfigurationError", async ({ expect }) => {
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
      const error = await uploadError(makePublisher(undefined, undefined, ["cscLink", "SNAP_CSC_LINK"]))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      const message = (error as Error).message
      expect(message).toContain('none of the sources snapcraft.allowedCredentials lists (["cscLink","SNAP_CSC_LINK"]) is set')
      expect(message).toContain('list "snapcraftLogin"')
      expect(message).toMatch(new RegExp(`See ${DOCS}$`))
      expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    })

    test("empty or whitespace-only credential sources count as not set", async ({ expect }) => {
      vi.stubEnv("SNAP_CSC_LINK", "  ")
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", " \n ")
      const error = await uploadError(makePublisher(undefined, "", ["cscLink", "SNAP_CSC_LINK", "SNAPCRAFT_STORE_CREDENTIALS"]))
      expect(error).toBeInstanceOf(InvalidConfigurationError)
      expect((error as Error).message).toContain("none of the sources")
      expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    })

    test("snapcraft gets the store credentials but no other secret of the publish environment", async ({ expect }) => {
      vi.stubEnv("GH_TOKEN", "github-token")
      vi.stubEnv("CSC_KEY_PASSWORD", "signing-password")
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
      await makePublisher(undefined, BASE64, ["cscLink"]).upload(makeTask())
      const env = spawnEnv()
      expect(env.SNAPCRAFT_STORE_CREDENTIALS).toBe(CREDS)
      expect(env).not.toHaveProperty("GH_TOKEN")
      expect(env).not.toHaveProperty("CSC_KEY_PASSWORD")
      // the key keeps its casing ("Path" on Windows)
      expect(Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1]).toBe(process.env.PATH)
    })

    test("SNAPCRAFT_STORE_AUTH (the credential format, e.g. candid) reaches snapcraft with the credentials", async ({ expect }) => {
      vi.stubEnv("SNAPCRAFT_STORE_AUTH", "candid")
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
      await makePublisher(undefined, BASE64, ["cscLink"]).upload(makeTask())
      expect(spawnEnv().SNAPCRAFT_STORE_AUTH).toBe("candid")
      expect(spawnEnv().SNAPCRAFT_STORE_CREDENTIALS).toBe(CREDS)
    })

    test("cscLink takes priority over SNAP_CSC_LINK, which takes priority over SNAPCRAFT_STORE_CREDENTIALS, when all are listed", async ({ expect }) => {
      vi.stubEnv("SNAP_CSC_LINK", Buffer.from("from-env").toString("base64"))
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", "from-store-credentials")
      await makePublisher(undefined, BASE64).upload(makeTask())
      expect(spawnEnv().SNAPCRAFT_STORE_CREDENTIALS).toBe(CREDS)

      vi.mocked(spawn).mockClear()
      await makePublisher().upload(makeTask())
      expect(spawnEnv().SNAPCRAFT_STORE_CREDENTIALS).toBe("from-env")
    })

    test("empty decoded credentials → rejects with descriptive error", async ({ expect }) => {
      // "  " encodes to "ICA=" (ends with "="), so the isBase64 heuristic fires
      const emptyBase64 = Buffer.from("  ").toString("base64")
      await expect(makePublisher(undefined, emptyBase64).upload(makeTask())).rejects.toThrow(/empty/)
    })

    test("absolute file path → reads file and injects credentials", async ({ expect, tmpDir }) => {
      const { writeFile } = await import("fs/promises")
      const dir = await tmpDir.getTempDir({ prefix: "snap-store-credentials" })
      const { mkdir } = await import("fs/promises")
      await mkdir(dir, { recursive: true })
      const file = `${dir}/creds.txt`
      await writeFile(file, CREDS, "utf8")
      vi.stubEnv("SNAPCRAFT_STORE_CREDENTIALS", undefined)
      await makePublisher(undefined, file, ["cscLink"]).upload(makeTask())
      expect(spawnEnv().SNAPCRAFT_STORE_CREDENTIALS).toBe(CREDS)
    })
  })

  describe("upload — error handling", () => {
    test("rejects when snapcraft upload fails", async ({ expect }) => {
      vi.mocked(spawn).mockRejectedValue(new Error("Exit code: 1. snapcraft upload failed"))
      await expect(makePublisher().upload(makeTask())).rejects.toThrow(/snapcraft upload failed/)
    })

    test("rejects when checkSnapcraft fails (not installed)", async ({ expect }) => {
      vi.mocked(exec).mockRejectedValue(new Error("ENOENT"))
      vi.mocked(spawn).mockResolvedValue(undefined)
      await expect(makePublisher().upload(makeTask())).rejects.toThrow(/snapcraft is not installed/)
      expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    })

    test("does not call spawn when version check fails", async ({ expect }) => {
      vi.mocked(exec).mockResolvedValue("snapcraft, version 1.2.3")
      await expect(makePublisher().upload(makeTask())).rejects.toThrow()
      expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    })
  })
})
