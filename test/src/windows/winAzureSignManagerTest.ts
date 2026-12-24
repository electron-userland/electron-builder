import { doMergeConfigs, getConfig } from "app-builder-lib/internal"
import { WindowsSignAzureManager } from "app-builder-lib/src/codeSign/win/windowsSignAzureManager"
import type { WindowsAzureSigningConfig } from "app-builder-lib/src/options/winOptions"
import type { Configuration } from "app-builder-lib"
import type { WinPackager } from "app-builder-lib/src/winPackager"
import type { WindowsSignOptions } from "app-builder-lib/src/codeSign/win/windowsCodeSign"
import { getAtsBundleDir, getDotnetRuntimeDir, getWindowsKitsBundle } from "app-builder-lib/src/toolsets/winCodeSign"
import { InvalidConfigurationError, log } from "builder-util"
import { readJson } from "fs-extra"
import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { afterEach, beforeEach, describe, test, vi } from "vitest"

vi.mock("app-builder-lib/src/toolsets/winCodeSign", async importOriginal => {
  const actual = await importOriginal<typeof import("app-builder-lib/src/toolsets/winCodeSign")>()
  return { ...actual, getWindowsKitsBundle: vi.fn(), getAtsBundleDir: vi.fn(), getDotnetRuntimeDir: vi.fn() }
})

// ─── Test helpers ─────────────────────────────────────────────────────────────

type ExecArgs = [string, string[], ...unknown[]]

function makeVm(execSpy: ReturnType<typeof vi.fn>) {
  return {
    powershellCommand: { value: Promise.resolve("pwsh.exe") },
    exec: execSpy,
    toVmFile: (f: string) => f,
  }
}

// Default to a pre-1.3.0 winCodeSign pin so signFile() exercises the legacy PowerShell
// (Invoke-TrustedSigning) path. The modern default (unset / null / "latest" → newest bundle →
// signtool /dlib) is covered in winSignToolManagerTest's "signFileWithDlib" suite.
function makePackager(azureSignConfig: Partial<WindowsAzureSigningConfig>, vm?: ReturnType<typeof makeVm>, toolsets: any = { winCodeSign: "1.2.1" }): WinPackager {
  const mockVm = vm ?? makeVm(vi.fn().mockResolvedValue(""))
  return {
    platformOptions: { sign: azureSignConfig },
    vm: { value: Promise.resolve(mockVm) },
    config: { toolsets },
    buildResourcesDir: "",
  } as unknown as WinPackager
}

const baseAzureOpts: WindowsAzureSigningConfig = {
  type: "azure",
  publisherName: "CN=Test Publisher, O=Test Publisher Inc, C=US",
  endpoint: "https://weu.codesigning.azure.net/",
  certificateProfileName: "my-profile",
  codeSigningAccountName: "my-account",
}

const envAzureOpts: WindowsAzureSigningConfig = { ...baseAzureOpts, allowedCredentials: ["EnvironmentCredential"] }

// Decode the -EncodedCommand Base64 argument to a plain PowerShell command string
function decodeEncodedCommand(base64: string): string {
  return Buffer.from(base64, "base64").toString("utf16le")
}

// Extract the -EncodedCommand value from exec call args
function captureEncodedCommand(execArgs: ExecArgs): string {
  const [, args] = execArgs
  const idx = args.indexOf("-EncodedCommand")
  if (idx === -1) {
    throw new Error("No -EncodedCommand found in exec call")
  }
  return decodeEncodedCommand(args[idx + 1])
}

// ─── computedPublisherName ────────────────────────────────────────────────────

describe("WindowsSignAzureManager.computedPublisherName", () => {
  test("wraps a single publisherName string in an array", async ({ expect }) => {
    const manager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, publisherName: "CN=ACME Corp, O=ACME Corp" }))
    const result = await manager.computedPublisherName.value
    expect(result).toEqual(["CN=ACME Corp, O=ACME Corp"])
  })

  test("accepts a CN-only DN", async ({ expect }) => {
    const manager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, publisherName: "CN=ACME Corp" }))
    await expect(manager.computedPublisherName.value).resolves.toEqual(["CN=ACME Corp"])
  })

  test.for(["ACME Corp", "CN="])("throws synchronously when publisherName %j is not a DN (electron-builder v27)", (publisherName, { expect }) => {
    const manager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, publisherName }))
    expect(() => manager.computedPublisherName.value).toThrow(/is not a distinguished name\. Since electron-builder v27/)
    expect(() => manager.computedPublisherName.value).toThrow(/v27-build-changes#windows-publishername-must-be-a-distinguished-name$/)
  })

  test("throws synchronously when publisherName is empty", ({ expect }) => {
    const manager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, publisherName: "" }))
    expect(() => manager.computedPublisherName.value).toThrow("publisherName")
  })

  test("throws synchronously when publisherName is null", ({ expect }) => {
    const manager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, publisherName: null as any }))
    expect(() => manager.computedPublisherName.value).toThrow("publisherName")
  })
})

// ─── signFile ─────────────────────────────────────────────────────────────────

describe("WindowsSignAzureManager.signFile", { concurrent: false }, () => {
  let execSpy: ReturnType<typeof vi.fn>
  let manager: WindowsSignAzureManager
  const filePath = "C:\\builds\\app\\my-app.exe"
  const signOptions: WindowsSignOptions = {
    path: filePath,
    options: { sign: envAzureOpts },
  }

  beforeEach(() => {
    execSpy = vi.fn().mockResolvedValue("")
    manager = new WindowsSignAzureManager(makePackager(envAzureOpts, makeVm(execSpy)))
  })

  test("rejects a publisherName that is not a DN before signing anything", async ({ expect }) => {
    const bareNameManager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, publisherName: "Test Publisher" }, makeVm(execSpy)))
    await expect(bareNameManager.signFile(signOptions)).rejects.toThrow(/Since electron-builder v27/)
    expect(execSpy).not.toHaveBeenCalled()
  })

  test("passes the AZURE_* credential variables explicitly, since a child process gets no credentials otherwise", async ({ expect }) => {
    vi.stubEnv("AZURE_CLIENT_SECRET", "azure-secret")
    vi.stubEnv("AZURE_TENANT_ID", "tenant")
    vi.stubEnv("GH_TOKEN", "github-token")
    try {
      await manager.signFile(signOptions)
    } finally {
      vi.unstubAllEnvs()
    }
    const env = (execSpy.mock.calls[0][2] as { env: Record<string, string> }).env
    expect(env.AZURE_CLIENT_SECRET).toBe("azure-secret")
    expect(env.AZURE_TENANT_ID).toBe("tenant")
    expect(env).not.toHaveProperty("GH_TOKEN")
  })

  test("invokes PowerShell via -EncodedCommand flag", async ({ expect }) => {
    await manager.signFile(signOptions)
    const [, args] = execSpy.mock.calls[0] as ExecArgs
    expect(args).toContain("-EncodedCommand")
    expect(args).toContain("-NoProfile")
    expect(args).toContain("-NonInteractive")
  })

  test("decoded command calls Invoke-TrustedSigning", async ({ expect }) => {
    await manager.signFile(signOptions)
    const psCommand = captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
    expect(psCommand).toMatch(/^Invoke-TrustedSigning\b/)
  })

  test("includes all required Azure signing parameters", async ({ expect }) => {
    await manager.signFile(signOptions)
    const psCommand = captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
    expect(psCommand).toContain(`-Endpoint '${baseAzureOpts.endpoint}'`)
    expect(psCommand).toContain(`-CertificateProfileName '${baseAzureOpts.certificateProfileName}'`)
    expect(psCommand).toContain(`-CodeSigningAccountName '${baseAzureOpts.codeSigningAccountName}'`)
    expect(psCommand).toContain(`-Files '${filePath}'`)
  })

  test("applies default values for optional parameters", async ({ expect }) => {
    await manager.signFile(signOptions)
    const psCommand = captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
    expect(psCommand).toContain("-TimestampRfc3161 'http://timestamp.acs.microsoft.com'")
    expect(psCommand).toContain("-TimestampDigest 'SHA256'")
    expect(psCommand).toContain("-FileDigest 'SHA256'")
  })

  test("uses caller-supplied optional params when provided", async ({ expect }) => {
    const opts: WindowsAzureSigningConfig = {
      ...envAzureOpts,
      timestampRfc3161: "http://custom-tsa.example.com",
      timestampDigest: "SHA384",
      fileDigest: "SHA512",
    }
    const manager2 = new WindowsSignAzureManager(makePackager(opts, makeVm(execSpy)))
    await manager2.signFile({ path: filePath, options: { sign: opts } })
    const psCommand = captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
    expect(psCommand).toContain("-TimestampRfc3161 'http://custom-tsa.example.com'")
    expect(psCommand).toContain("-TimestampDigest 'SHA384'")
    expect(psCommand).toContain("-FileDigest 'SHA512'")
  })

  test("excludes publisherName from the PowerShell command", async ({ expect }) => {
    await manager.signFile(signOptions)
    const psCommand = captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
    expect(psCommand).not.toContain("publisherName")
    expect(psCommand).not.toContain("PublisherName")
    expect(psCommand).not.toContain(baseAzureOpts.publisherName)
  })

  test("passes additionalMetadata args through to the command", async ({ expect }) => {
    const opts = { ...baseAzureOpts, additionalMetadata: { ExcludeCredentials: "true" } }
    const manager2 = new WindowsSignAzureManager(makePackager(opts, makeVm(execSpy)))
    await manager2.signFile({ path: filePath, options: { sign: opts } })
    const psCommand = captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
    expect(psCommand).toContain("-ExcludeCredentials 'true'")
  })

  test("throws when additionalMetadata contains an invalid key", async ({ expect }) => {
    const opts = { ...envAzureOpts, additionalMetadata: { "bad;key": "value" } as any }
    const manager2 = new WindowsSignAzureManager(makePackager(opts, makeVm(execSpy)))
    await expect(manager2.signFile({ path: filePath, options: { sign: opts } as any })).rejects.toThrow("not a valid PowerShell parameter name")
  })

  test("escapes single quotes in parameter values", async ({ expect }) => {
    const pathWithQuote = "C:\\user's documents\\app.exe"
    await manager.signFile({ path: pathWithQuote, options: { sign: envAzureOpts } })
    const psCommand = captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
    // PowerShell single-quote escaping: ' → ''
    expect(psCommand).toContain(`-Files 'C:\\user''s documents\\app.exe'`)
  })

  test(`returns "signed" on success`, async ({ expect }) => {
    const result = await manager.signFile(signOptions)
    expect(result).toBe("signed")
  })

  test("the encoded command round-trips correctly through Base64 UTF-16LE", async ({ expect }) => {
    await manager.signFile(signOptions)
    const [, args] = execSpy.mock.calls[0] as ExecArgs
    const encodedIdx = args.indexOf("-EncodedCommand")
    const base64 = args[encodedIdx + 1]
    // Must decode cleanly with no replacement characters
    const decoded = decodeEncodedCommand(base64)
    expect(decoded).not.toContain("�")
    expect(decoded.startsWith("Invoke-TrustedSigning")).toBe(true)
  })
})

// ─── allowedCredentials ───────────────────────────────────────────────────────

const allCredentialTypes = [
  "EnvironmentCredential",
  "WorkloadIdentityCredential",
  "ManagedIdentityCredential",
  "SharedTokenCacheCredential",
  "VisualStudioCredential",
  "VisualStudioCodeCredential",
  "AzureCliCredential",
  "AzurePowerShellCredential",
  "AzureDeveloperCliCredential",
  "InteractiveBrowserCredential",
]

function excludeSwitches(psCommand: string): string[] {
  return [...psCommand.matchAll(/-Exclude(\w+Credential)\b/g)].map(it => it[1])
}

describe("WindowsSignAzureManager allowedCredentials (legacy PowerShell)", { concurrent: false }, () => {
  const filePath = "C:\\builds\\app\\my-app.exe"

  async function signLegacy(sign: WindowsAzureSigningConfig): Promise<string> {
    const execSpy = vi.fn().mockResolvedValue("")
    await new WindowsSignAzureManager(makePackager(sign, makeVm(execSpy))).signFile({ path: filePath, options: { sign } })
    return captureEncodedCommand(execSpy.mock.calls[0] as ExecArgs)
  }

  test("excludes every credential type not listed in allowedCredentials", async ({ expect }) => {
    const psCommand = await signLegacy({ ...baseAzureOpts, allowedCredentials: ["AzureCliCredential"] })
    expect(excludeSwitches(psCommand)).toEqual(allCredentialTypes.filter(it => it !== "AzureCliCredential"))
    expect(psCommand).toContain("-ExcludeManagedIdentityCredential:$true")
    expect(psCommand).toContain("-ExcludeEnvironmentCredential:$true")
  })

  test("adds no exclusion when additionalMetadata sets ExcludeCredentials", async ({ expect }) => {
    const psCommand = await signLegacy({ ...baseAzureOpts, additionalMetadata: { ExcludeCredentials: "ManagedIdentityCredential" } })
    expect(excludeSwitches(psCommand)).toEqual([])
  })

  test("leaves an Exclude<Type> switch set in additionalMetadata to it", async ({ expect }) => {
    const psCommand = await signLegacy({ ...envAzureOpts, additionalMetadata: { ExcludeAzureCliCredential: "true" } })
    expect(psCommand).toContain("-ExcludeAzureCliCredential 'true'")
    expect(psCommand).not.toContain("-ExcludeAzureCliCredential:$true")
    expect(excludeSwitches(psCommand).filter(it => it === "AzureCliCredential")).toHaveLength(1)
  })
})

describe("WindowsSignAzureManager credential notices", { concurrent: false }, () => {
  const excludeCredentialsNotice = "azure-exclude-credentials"

  beforeEach(() => log.resetLimits())
  afterEach(() => log.resetLimits())

  async function signTwice(sign: WindowsAzureSigningConfig): Promise<void> {
    for (let i = 0; i < 2; i++) {
      await new WindowsSignAzureManager(makePackager(sign)).signFile({ path: "C:\\app.exe", options: { sign } })
    }
  }

  test("announces nothing when allowedCredentials is set", async ({ expect }) => {
    await signTwice({ ...baseAzureOpts, allowedCredentials: ["AzureCliCredential"] })
    expect(log.once(excludeCredentialsNotice).isExhausted).toBe(false)
  })

  test("warns once per process that additionalMetadata.ExcludeCredentials without allowedCredentials leaves the other types enabled", async ({ expect }) => {
    await signTwice({ ...baseAzureOpts, additionalMetadata: { ExcludeCredentials: "ManagedIdentityCredential" } })
    expect(log.once(excludeCredentialsNotice).isExhausted).toBe(true)
  })
})

describe("WindowsSignAzureManager allowedCredentials validation", { concurrent: false }, () => {
  const signOptions = { path: "C:\\app.exe", options: {} }

  test.for([
    ["legacy PowerShell", { winCodeSign: "1.2.1" }],
    ["signtool /dlib", { winCodeSign: "1.3.0" }],
  ] as const)("rejects a configuration without allowedCredentials or ExcludeCredentials before signing (%s)", async ([, toolsets], { expect }) => {
    const execSpy = vi.fn().mockResolvedValue("")
    const manager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, additionalMetadata: { CorrelationId: "run-1" } }, makeVm(execSpy), toolsets))
    const error = await manager.signFile(signOptions).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toBe(
      'Azure Trusted Signing needs win.sign.allowedCredentials listing the credential types to try, e.g. ["EnvironmentCredential"] for the AZURE_* environment variables. ' +
        "See https://www.electron.build/docs/migration/v27-build-changes#azure-trusted-signing-allowed-credentials"
    )
    expect(execSpy).not.toHaveBeenCalled()
  })

  test("rejects allowedCredentials reset to null by a later configuration layer", async ({ expect }) => {
    const sign: WindowsAzureSigningConfig = { ...baseAzureOpts, allowedCredentials: null }
    const error = await new WindowsSignAzureManager(makePackager(sign)).signFile(signOptions).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toContain("Azure Trusted Signing needs win.sign.allowedCredentials")
  })

  test("signs without allowedCredentials when additionalMetadata sets ExcludeCredentials", async ({ expect }) => {
    const execSpy = vi.fn().mockResolvedValue("")
    const sign: WindowsAzureSigningConfig = { ...baseAzureOpts, additionalMetadata: { ExcludeCredentials: "ManagedIdentityCredential" } }
    await expect(new WindowsSignAzureManager(makePackager(sign, makeVm(execSpy))).signFile(signOptions)).resolves.toBe("signed")
    expect(execSpy).toHaveBeenCalledTimes(1)
  })

  test.for([
    ["empty", []],
    ["unknown type", ["EnvironmentCredential", "DefaultAzureCredential"]],
  ] as const)("rejects an allowedCredentials list that is %s before signing", async ([, allowedCredentials], { expect }) => {
    const execSpy = vi.fn().mockResolvedValue("")
    const manager = new WindowsSignAzureManager(makePackager({ ...baseAzureOpts, allowedCredentials: allowedCredentials as any }, makeVm(execSpy)))
    const error = await manager.signFile(signOptions).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toMatch(
      /win\.sign\.allowedCredentials must list one or more of EnvironmentCredential, .* See https:\/\/www\.electron\.build\/docs\/migration\/v27-build-changes#azure-trusted-signing-allowed-credentials$/
    )
    expect(execSpy).not.toHaveBeenCalled()
  })

  test("rejects allowedCredentials combined with additionalMetadata.ExcludeCredentials before signing", async ({ expect }) => {
    const execSpy = vi.fn().mockResolvedValue("")
    const sign: WindowsAzureSigningConfig = { ...baseAzureOpts, allowedCredentials: ["EnvironmentCredential"], additionalMetadata: { ExcludeCredentials: "AzureCliCredential" } }
    const manager = new WindowsSignAzureManager(makePackager(sign, makeVm(execSpy)))
    const error = await manager.signFile(signOptions).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidConfigurationError)
    expect((error as Error).message).toContain("set only allowedCredentials")
    expect((error as Error).message).toMatch(/ See https:\/\/www\.electron\.build\/docs\/migration\/v27-build-changes#azure-trusted-signing-allowed-credentials$/)
    expect(execSpy).not.toHaveBeenCalled()
  })
})

describe("WindowsSignAzureManager allowedCredentials (signtool /dlib)", { concurrent: false }, () => {
  beforeEach(() => {
    vi.mocked(getWindowsKitsBundle).mockResolvedValue({ kit: path.resolve("/mock-kits", "x64"), appxAssets: path.resolve("/mock-kits") })
    vi.mocked(getAtsBundleDir).mockResolvedValue("/mock-ats-bundle")
    vi.mocked(getDotnetRuntimeDir).mockResolvedValue("/mock-dotnet-runtime")
  })

  async function signedMetadata(sign: WindowsAzureSigningConfig, tempDir: string): Promise<Record<string, unknown>> {
    const execSpy = vi.fn().mockResolvedValue("")
    const packager = {
      platformOptions: { sign },
      config: { toolsets: { winCodeSign: "1.3.0" } },
      buildResourcesDir: "",
      getTempFile: (ext: string) => Promise.resolve(path.join(tempDir, `metadata${ext}`)),
    } as unknown as WinPackager
    const manager = new WindowsSignAzureManager(packager)
    ;(manager as any).vm = { toVmFile: (f: string) => f, exec: execSpy }
    await manager.signFile({ path: path.join(tempDir, "app.exe"), options: { sign } })
    const args = execSpy.mock.calls[0][1] as string[]
    return readJson(args[args.indexOf("/dmdf") + 1])
  }

  test("writes ExcludeCredentials for every type not listed in allowedCredentials", async ({ expect, tmpDir }) => {
    const sign: WindowsAzureSigningConfig = { ...baseAzureOpts, allowedCredentials: ["EnvironmentCredential", "ManagedIdentityCredential"] }
    const metadata = await signedMetadata(sign, await tmpDir.createTempDir({ prefix: "azure-dlib-credentials" }))
    expect(metadata.ExcludeCredentials).toEqual(allCredentialTypes.filter(it => it !== "EnvironmentCredential" && it !== "ManagedIdentityCredential"))
  })

  test("keeps the ExcludeCredentials value set in additionalMetadata", async ({ expect, tmpDir }) => {
    const sign: WindowsAzureSigningConfig = { ...baseAzureOpts, additionalMetadata: { ExcludeCredentials: "ManagedIdentityCredential", CorrelationId: "run-1" } }
    const metadata = await signedMetadata(sign, await tmpDir.createTempDir({ prefix: "azure-dlib-credentials" }))
    expect(metadata.ExcludeCredentials).toBe("ManagedIdentityCredential")
    expect(metadata.CorrelationId).toBe("run-1")
  })
})

describe("win.sign.allowedCredentials: a later configuration layer replaces an earlier one", () => {
  const azure = (allowedCredentials?: WindowsAzureSigningConfig["allowedCredentials"]): WindowsAzureSigningConfig =>
    allowedCredentials === undefined ? baseAzureOpts : { ...baseAzureOpts, allowedCredentials }
  const allowedOf = (config: Configuration) => (config.win?.sign as WindowsAzureSigningConfig | undefined)?.allowedCredentials

  test("an extends child narrows its parent's list, which stays untouched", ({ expect }) => {
    const parent: Configuration = { win: { sign: azure(["EnvironmentCredential", "ManagedIdentityCredential", "AzureCliCredential"]) } }
    const merged = doMergeConfigs([parent, { win: { sign: azure(["EnvironmentCredential"]) } }])
    expect(allowedOf(merged)).toEqual(["EnvironmentCredential"])
    expect(allowedOf(parent)).toEqual(["EnvironmentCredential", "ManagedIdentityCredential", "AzureCliCredential"])
  })

  test("a child that does not set it keeps the parent's list, and one that sets it to null resets it to unset", ({ expect }) => {
    const parent: Configuration = { win: { sign: azure(["ManagedIdentityCredential"]) } }
    expect(allowedOf(doMergeConfigs([parent, { win: { sign: azure() } }]))).toEqual(["ManagedIdentityCredential"])
    expect(allowedOf(doMergeConfigs([parent, { win: { sign: azure(null) } }]))).toBeNull()
  })

  test("the config file narrows an extends parent's list, and a programmatic (or -c) configuration narrows the config file's", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.getTempDir({ prefix: "azure-allowed-credentials" })
    await mkdir(projectDir, { recursive: true })
    await writeFile(path.join(projectDir, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }))
    await writeFile(path.join(projectDir, "parent.json"), JSON.stringify({ win: { sign: azure(["EnvironmentCredential", "ManagedIdentityCredential", "AzureCliCredential"]) } }))
    await writeFile(
      path.join(projectDir, "electron-builder.json"),
      JSON.stringify({ extends: "./parent.json", win: { sign: azure(["EnvironmentCredential", "AzureCliCredential"]) } })
    )

    expect(allowedOf(await getConfig(projectDir, null, null))).toEqual(["EnvironmentCredential", "AzureCliCredential"])
    expect(allowedOf(await getConfig(projectDir, null, { win: { sign: azure(["EnvironmentCredential"]) } }))).toEqual(["EnvironmentCredential"])
  })
})
