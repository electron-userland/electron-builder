import { describe, expect, test, vi } from "vitest"
import {
  canonicalizeForSigning,
  collectManifestSignatures,
  computeUpdateManifestKeyId,
  MAX_MANIFEST_SIGNATURES,
  normalizePublicKeyList,
  parsePublicKey,
  splitPemBlocks,
  UpdateFileInfo,
  UpdateInfo,
  UPDATE_MANIFEST_SIGNATURE_VERSION,
  validateSignedManifestShape,
  verifyManifestSignature,
  verifyManifestSignatures,
  WindowsUpdateInfo,
} from "builder-util-runtime"
import { createUpdateManifestSignatures, derivePublicKeyPem, generateUpdateSigningKeypair, parsePrivateKey, signUpdateManifest } from "builder-util"
import nodeCrypto, { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from "crypto"
import { syncBuiltinESMExports } from "module"

function makeInfo(overrides: Partial<UpdateInfo> = {}): UpdateInfo {
  return {
    version: "1.2.3",
    files: [{ url: "App-1.2.3.exe", sha512: "abc123", size: 8123456 }],
    path: "App-1.2.3.exe",
    sha512: "abc123",
    releaseDate: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

/** Returns a copy of `info` carrying a valid signature for `privateKeyPem` (UpdateInfo.signature is readonly). */
function signed(info: UpdateInfo, privateKeyPem: string): UpdateInfo {
  return { ...info, signature: signUpdateManifest(info, privateKeyPem) }
}

describe("canonicalizeForSigning", () => {
  test("is stable regardless of file order", () => {
    const a = makeInfo({
      files: [
        { url: "a.exe", sha512: "h1", size: 1 },
        { url: "b.exe", sha512: "h2", size: 2 },
      ],
    })
    const b = makeInfo({
      files: [
        { url: "b.exe", sha512: "h2", size: 2 },
        { url: "a.exe", sha512: "h1", size: 1 },
      ],
    })
    expect(canonicalizeForSigning(a)).toBe(canonicalizeForSigning(b))
  })

  test("includes version prefix, version, staging and files; excludes cosmetic fields", () => {
    const canonical = canonicalizeForSigning(makeInfo({ stagingPercentage: 25, releaseNotes: "irrelevant", releaseName: "irrelevant" }))
    expect(canonical.startsWith(UPDATE_MANIFEST_SIGNATURE_VERSION)).toBe(true)
    expect(canonical).toContain('version:"1.2.3"')
    expect(canonical).toContain("staging:25")
    expect(canonical).toContain('file:"App-1.2.3.exe"\t"abc123"\t8123456')
    expect(canonical).not.toContain("irrelevant")
  })

  test("releaseDate/releaseNotes changes do not affect the canonical payload", () => {
    const base = canonicalizeForSigning(makeInfo())
    const changed = canonicalizeForSigning(makeInfo({ releaseDate: "2099-12-31T23:59:59.000Z", releaseNotes: "new" }))
    expect(base).toBe(changed)
  })
})

describe("sign / verify round-trip", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  test("verifies a correctly signed manifest", () => {
    const info = signed(makeInfo(), privateKeyPem)
    expect(verifyManifestSignature(info, publicKeyPem)).toBe(true)
  })

  test("derived public key matches the generated one for verification", () => {
    const info = signed(makeInfo(), privateKeyPem)
    expect(verifyManifestSignature(info, derivePublicKeyPem(privateKeyPem))).toBe(true)
  })

  test("rejects a tampered sha512", () => {
    const info = signed(makeInfo(), privateKeyPem)
    const tampered = makeInfo({ files: [{ url: "App-1.2.3.exe", sha512: "EVIL", size: 8123456 }], signature: info.signature })
    expect(verifyManifestSignature(tampered, publicKeyPem)).toBe(false)
  })

  test("rejects a tampered version", () => {
    const info = signed(makeInfo(), privateKeyPem)
    const tampered = makeInfo({ version: "9.9.9", signature: info.signature })
    expect(verifyManifestSignature(tampered, publicKeyPem)).toBe(false)
  })

  test("rejects an added file", () => {
    const info = signed(makeInfo(), privateKeyPem)
    const tampered = makeInfo({
      files: [
        { url: "App-1.2.3.exe", sha512: "abc123", size: 8123456 },
        { url: "evil.exe", sha512: "deadbeef", size: 10 },
      ],
      signature: info.signature,
    })
    expect(verifyManifestSignature(tampered, publicKeyPem)).toBe(false)
  })

  test("rejects a wrong key", () => {
    const info = signed(makeInfo(), privateKeyPem)
    const otherKey = generateUpdateSigningKeypair().publicKeyPem
    expect(verifyManifestSignature(info, otherKey)).toBe(false)
  })

  test("rejects a missing signature", () => {
    expect(verifyManifestSignature(makeInfo(), publicKeyPem)).toBe(false)
  })

  test("rejects a truncated/garbage signature without throwing", () => {
    const info = makeInfo({ signature: "not-base64-or-valid!!" })
    expect(verifyManifestSignature(info, publicKeyPem)).toBe(false)
  })

  test("staging percentage is covered by the signature", () => {
    const info = signed(makeInfo({ stagingPercentage: 10 }), privateKeyPem)
    const tampered = makeInfo({ stagingPercentage: 100, signature: info.signature })
    expect(verifyManifestSignature(tampered, publicKeyPem)).toBe(false)
  })
})

// ── trust lists and multi-signature manifests (key rotation) ─────────────────

/** Returns a copy of `info` signed by every key in `privateKeyPems`: `signatures` per key, `signature` = first key's. */
function multiSigned(info: UpdateInfo, privateKeyPems: Array<string>): UpdateInfo {
  const signatures = createUpdateManifestSignatures(info, privateKeyPems)
  return { ...info, signature: signatures[0].signature, signatures }
}

describe("computeUpdateManifestKeyId", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  test("is 64 lowercase hex chars (SHA-256 of SPKI DER)", () => {
    const keyId = computeUpdateManifestKeyId(publicKeyPem)
    expect(keyId).toMatch(/^[0-9a-f]{64}$/)
  })

  test("is stable across PEM / base64-SPKI / KeyObject / private-key inputs", () => {
    const fromPem = computeUpdateManifestKeyId(publicKeyPem)
    const spkiBase64 = publicKeyPem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, "")
    expect(computeUpdateManifestKeyId(spkiBase64)).toBe(fromPem)
    expect(computeUpdateManifestKeyId(createPublicKey(publicKeyPem))).toBe(fromPem)
    expect(computeUpdateManifestKeyId(parsePrivateKey(privateKeyPem))).toBe(fromPem)
  })

  test("differs between keys", () => {
    expect(computeUpdateManifestKeyId(generateUpdateSigningKeypair().publicKeyPem)).not.toBe(computeUpdateManifestKeyId(publicKeyPem))
  })

  test("rejects a non-Ed25519 key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey
    expect(() => computeUpdateManifestKeyId(rsa)).toThrow(/Ed25519/)
  })
})

describe("a private key is never a trusted key", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const body = privateKeyPem.split("\n")[1]
  const errorOf = (action: () => unknown): any => {
    try {
      action()
    } catch (e: unknown) {
      return e
    }
    return null
  }

  test("parsePublicKey refuses a private key PEM, also next to a public key or encrypted, without showing it", () => {
    const encrypted = createPrivateKey(privateKeyPem).export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "passphrase" }).toString()
    for (const value of [privateKeyPem, `${publicKeyPem}\n${privateKeyPem}`, encrypted]) {
      const error = errorOf(() => parsePublicKey(value))
      expect(error).toMatchObject({ code: "ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY" })
      expect(error.message).not.toContain(body)
      expect(error.message).toMatch(/ See https:\/\/www\.electron\.build\/docs\/migration\/v27-runtime-changes#unreadable-update-manifest-key$/)
    }
    // the DER of a private key without its PEM label is read as a public key, which it is not: refused, never derived
    const der = createPrivateKey(privateKeyPem).export({ type: "pkcs8", format: "der" }).toString("base64")
    expect(() => parsePublicKey(der)).toThrow()
    expect(parsePublicKey(publicKeyPem).type).toBe("public")
  })

  test("verifyManifestSignatures and computeUpdateManifestKeyId refuse it as a public key", () => {
    const info = signed(makeInfo(), privateKeyPem)
    expect(errorOf(() => verifyManifestSignatures(info, [privateKeyPem]))).toMatchObject({ code: "ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY" })
    expect(errorOf(() => computeUpdateManifestKeyId(privateKeyPem))).toMatchObject({ code: "ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY" })
    // the public key of the pair verifies, and a private KeyObject names its key
    expect(verifyManifestSignatures(info, [publicKeyPem])).toEqual({ ok: true, keyId: computeUpdateManifestKeyId(parsePrivateKey(privateKeyPem)) })
  })
})

describe("splitPemBlocks / normalizePublicKeyList", () => {
  const a = generateUpdateSigningKeypair().publicKeyPem
  const b = generateUpdateSigningKeypair().publicKeyPem

  test("splits concatenated PEM blocks and tolerates surrounding whitespace", () => {
    expect(splitPemBlocks(`\n${a}\n\n${b}\n`)).toEqual([a, b])
  })

  test("returns a bare base64 value as a single entry and blank input as empty", () => {
    expect(splitPemBlocks("MCowBQYDK2VwAyEA")).toEqual(["MCowBQYDK2VwAyEA"])
    expect(splitPemBlocks("  \n ")).toEqual([])
  })

  test("ignores text outside blocks, handles CRLF and skips malformed markers", () => {
    const crlf = a.replace(/\n/g, "\r\n")
    expect(splitPemBlocks(`# comment\r\n${crlf}\r\ntrailing junk\n${b}\n`)).toEqual([crlf, b])
    // a dangling BEGIN before a complete block is swallowed into that block (BEGIN ... first END), as before
    expect(splitPemBlocks(`-----BEGIN X-----\n${a}`)).toEqual([`-----BEGIN X-----\n${a}`])
    // an END marker with an empty or dashed label is not a terminator
    expect(splitPemBlocks(`${a}\n-----BEGIN K-----\nabc\n-----END -----\n-----END A-B-----\n-----END K-----`)).toEqual([
      a,
      "-----BEGIN K-----\nabc\n-----END -----\n-----END A-B-----\n-----END K-----",
    ])
    // a BEGIN marker with an empty label is skipped, the next well-formed one starts the block
    expect(splitPemBlocks(`-----BEGIN -----\n${a}`)).toEqual([a])
  })

  test("handles many unterminated BEGIN markers in linear time (CodeQL js/polynomial-redos)", () => {
    const hostile = "-----BEGIN ,-----".repeat(10_000)
    const start = Date.now()
    // no complete block: the whole (trimmed) input is handed back so the key parser reports the real problem
    expect(splitPemBlocks(hostile)).toEqual([hostile])
    expect(splitPemBlocks(`${hostile}\n${a}`)).toEqual([`${hostile}\n${a}`])
    expect(Date.now() - start).toBeLessThan(2_000)
  })

  test("normalizes null, a string, a multi-PEM string and an array to a flat list", () => {
    expect(normalizePublicKeyList(null)).toEqual([])
    expect(normalizePublicKeyList(undefined)).toEqual([])
    expect(normalizePublicKeyList(a)).toEqual([a])
    expect(normalizePublicKeyList(`${a}\n${b}`)).toEqual([a, b])
    expect(normalizePublicKeyList([a, b])).toEqual([a, b])
  })
})

describe("verifyManifestSignatures (trust list, multi-signature)", () => {
  const oldKey = generateUpdateSigningKeypair()
  const newKey = generateUpdateSigningKeypair()
  const strangerKey = generateUpdateSigningKeypair()

  test("createUpdateManifestSignatures emits one tagged entry per key, in order", () => {
    const signatures = createUpdateManifestSignatures(makeInfo(), [oldKey.privateKeyPem, newKey.privateKeyPem])
    expect(signatures.map(it => it.keyId)).toEqual([computeUpdateManifestKeyId(oldKey.publicKeyPem), computeUpdateManifestKeyId(newKey.publicKeyPem)])
    expect(signatures[0].signature).toBe(signUpdateManifest(makeInfo(), oldKey.privateKeyPem))
    expect(signatures[1].signature).toBe(signUpdateManifest(makeInfo(), newKey.privateKeyPem))
    expect(() => createUpdateManifestSignatures(makeInfo(), [])).toThrow(/no signing key/)
  })

  test("dual-signed manifest verifies with old-only, new-only and both trusted", () => {
    const info = multiSigned(makeInfo(), [oldKey.privateKeyPem, newKey.privateKeyPem])
    expect(verifyManifestSignatures(info, [oldKey.publicKeyPem])).toEqual({ ok: true, keyId: computeUpdateManifestKeyId(oldKey.publicKeyPem) })
    expect(verifyManifestSignatures(info, [newKey.publicKeyPem])).toEqual({ ok: true, keyId: computeUpdateManifestKeyId(newKey.publicKeyPem) })
    expect(verifyManifestSignatures(info, [oldKey.publicKeyPem, newKey.publicKeyPem]).ok).toBe(true)
    // the trust-list order decides which key is reported
    expect(verifyManifestSignatures(info, [newKey.publicKeyPem, oldKey.publicKeyPem]).keyId).toBe(computeUpdateManifestKeyId(newKey.publicKeyPem))
  })

  test("legacy single `signature` verifies against a trust list containing the signer", () => {
    const info = signed(makeInfo(), oldKey.privateKeyPem)
    expect(info.signatures).toBeUndefined()
    expect(verifyManifestSignatures(info, [newKey.publicKeyPem, oldKey.publicKeyPem])).toEqual({ ok: true, keyId: computeUpdateManifestKeyId(oldKey.publicKeyPem) })
    expect(verifyManifestSignatures(info, [newKey.publicKeyPem]).ok).toBe(false)
  })

  test("`signatures`-only manifest (no legacy field) verifies too", () => {
    const { signature: _dropped, ...info } = multiSigned(makeInfo(), [newKey.privateKeyPem])
    expect(verifyManifestSignatures(info, [newKey.publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignature(info, newKey.publicKeyPem)).toBe(true)
  })

  test("a trust list of only foreign keys rejects the manifest", () => {
    const info = multiSigned(makeInfo(), [oldKey.privateKeyPem, newKey.privateKeyPem])
    expect(verifyManifestSignatures(info, [strangerKey.publicKeyPem])).toEqual({ ok: false })
  })

  test("a wrong or foreign keyId tag does not block a valid untagged (legacy) signature", () => {
    const base = makeInfo()
    const validLegacy = signUpdateManifest(base, oldKey.privateKeyPem)
    const info: UpdateInfo = {
      ...base,
      signature: validLegacy,
      // tagged with old's id but produced by a stranger — must not be accepted, and must not prevent fallback
      signatures: [{ keyId: computeUpdateManifestKeyId(oldKey.publicKeyPem), signature: signUpdateManifest(base, strangerKey.privateKeyPem) }],
    }
    expect(verifyManifestSignatures(info, [oldKey.publicKeyPem])).toEqual({ ok: true, keyId: computeUpdateManifestKeyId(oldKey.publicKeyPem) })
  })

  test("a valid signature tagged with another key's id verifies: the tag is not signed", () => {
    const base = makeInfo()
    // valid signature by old, labeled with a stranger's id, and no legacy field
    const info: UpdateInfo = { ...base, signatures: [{ keyId: computeUpdateManifestKeyId(strangerKey.publicKeyPem), signature: signUpdateManifest(base, oldKey.privateKeyPem) }] }
    expect(verifyManifestSignatures(info, [oldKey.publicKeyPem])).toEqual({ ok: true, keyId: computeUpdateManifestKeyId(oldKey.publicKeyPem) })
  })

  test("a legacy signature repeated by an entry with a foreign keyId verifies", () => {
    const base = makeInfo()
    const valid = signUpdateManifest(base, oldKey.privateKeyPem)
    const keyId = computeUpdateManifestKeyId(oldKey.publicKeyPem)
    // a signer that writes the id in upper case: the legacy field repeats the entry's signature, as electron-builder writes it
    const info: UpdateInfo = { ...base, signature: valid, signatures: [{ keyId: keyId.toUpperCase(), signature: valid }] }
    expect(verifyManifestSignatures(info, [oldKey.publicKeyPem])).toEqual({ ok: true, keyId })
  })

  test("tampered payload fails for every trusted key even when dual-signed", () => {
    const info = multiSigned(makeInfo(), [oldKey.privateKeyPem, newKey.privateKeyPem])
    const tampered: UpdateInfo = { ...info, files: [{ url: "App-1.2.3.exe", sha512: "EVIL", size: 8123456 }] }
    expect(verifyManifestSignatures(tampered, [oldKey.publicKeyPem, newKey.publicKeyPem])).toEqual({ ok: false })
  })

  test("unsigned manifest or empty trust list is not ok", () => {
    expect(verifyManifestSignatures(makeInfo(), [oldKey.publicKeyPem])).toEqual({ ok: false })
    expect(verifyManifestSignatures(signed(makeInfo(), oldKey.privateKeyPem), [])).toEqual({ ok: false })
  })

  test("garbage entries in `signatures` are skipped without throwing", () => {
    const info: UpdateInfo = {
      ...signed(makeInfo(), oldKey.privateKeyPem),
      signatures: [{ keyId: "", signature: "" }, { keyId: computeUpdateManifestKeyId(oldKey.publicKeyPem), signature: "!!not base64!!" }, null as any],
    }
    expect(verifyManifestSignatures(info, [oldKey.publicKeyPem]).ok).toBe(true)
  })

  test("duplicate trusted keys are verified once", () => {
    const info = signed(makeInfo(), oldKey.privateKeyPem)
    expect(verifyManifestSignatures(info, [oldKey.publicKeyPem, oldKey.publicKeyPem]).ok).toBe(true)
  })

  test("malformed trusted key is a configuration error and throws", () => {
    const info = signed(makeInfo(), oldKey.privateKeyPem)
    expect(() => verifyManifestSignatures(info, ["not a key"])).toThrow()
  })
})

describe("collectManifestSignatures", () => {
  const { privateKeyPem, publicKeyPem } = generateUpdateSigningKeypair()

  test("returns tagged entries plus the legacy signature when it is not already listed", () => {
    const base = makeInfo()
    const legacy = signUpdateManifest(base, privateKeyPem)
    const other = signUpdateManifest(base, generateUpdateSigningKeypair().privateKeyPem)
    const keyId = computeUpdateManifestKeyId(publicKeyPem)
    expect(collectManifestSignatures({ ...base, signature: legacy, signatures: [{ keyId, signature: other }] })).toEqual([{ keyId, signature: other }, { signature: legacy }])
  })

  test("does not duplicate the legacy signature when `signatures` already carries it", () => {
    const info = multiSigned(makeInfo(), [privateKeyPem])
    expect(collectManifestSignatures(info)).toHaveLength(1)
  })

  test("is empty for an unsigned manifest", () => {
    expect(collectManifestSignatures(makeInfo())).toEqual([])
    expect(collectManifestSignatures(makeInfo({ signature: "", signatures: [] }))).toEqual([])
  })

  test("reads `signatures` only when it is a list, without throwing", () => {
    const legacy = signUpdateManifest(makeInfo(), privateKeyPem)
    for (const signatures of [1, {}, "signature", true]) {
      const info = { ...makeInfo(), signature: legacy, signatures } as unknown as UpdateInfo
      expect(collectManifestSignatures(info)).toEqual([{ signature: legacy }])
      expect(verifyManifestSignatures(info, [publicKeyPem]).ok).toBe(true)
      const { signature: _dropped, ...unsigned } = info
      expect(collectManifestSignatures(unsigned)).toEqual([])
      expect(verifyManifestSignatures(unsigned, [publicKeyPem])).toEqual({ ok: false })
    }
  })

  test("lists an entry repeated with the same keyId once", () => {
    const keyId = computeUpdateManifestKeyId(publicKeyPem)
    const entry = { keyId, signature: Buffer.alloc(64, 1).toString("base64") }
    const legacy = signUpdateManifest(makeInfo(), privateKeyPem)
    const info: UpdateInfo = { ...makeInfo(), signature: legacy, signatures: Array.from({ length: 1000 }, () => entry) }
    expect(collectManifestSignatures(info)).toEqual([entry, { signature: legacy }])
  })
})

describe("verifyManifestSignatures: the number of signatures", () => {
  const key = generateUpdateSigningKeypair()
  const keyId = computeUpdateManifestKeyId(key.publicKeyPem)
  // 64 bytes, the length of an Ed25519 signature, that no key made
  const bogus = (i: number) => Buffer.alloc(64, i + 1).toString("base64")
  const foreignId = (i: number) => createHash("sha256").update(String(i)).digest("hex")
  const signedWith = (signatures: Array<{ keyId: string; signature: string }>): UpdateInfo => ({
    ...makeInfo(),
    signature: signUpdateManifest(makeInfo(), key.privateKeyPem),
    signatures,
  })

  test(`a manifest carries at most ${MAX_MANIFEST_SIGNATURES} distinct signatures, checked before any key is parsed`, () => {
    expect(MAX_MANIFEST_SIGNATURES).toBe(16)
    const entries = Array.from({ length: MAX_MANIFEST_SIGNATURES }, (_, i) => ({ keyId: foreignId(i), signature: bogus(i) }))
    // 16 bogus signatures and the valid legacy one
    expect(verifyManifestSignatures(signedWith(entries), [key.publicKeyPem])).toEqual({ ok: false, reason: "17 distinct signatures, more than the 16 a manifest may carry" })
    // no key is parsed: a malformed one would throw
    expect(verifyManifestSignatures(signedWith(entries), ["not a key"]).reason).toBe("17 distinct signatures, more than the 16 a manifest may carry")
    // 15 bogus signatures and the valid one
    expect(verifyManifestSignatures(signedWith(entries.slice(1)), [key.publicKeyPem])).toEqual({ ok: true, keyId })
  })

  test("a signature repeated under other keyIds counts once", () => {
    const entries = Array.from({ length: 2 * MAX_MANIFEST_SIGNATURES }, (_, i) => ({ keyId: foreignId(i), signature: bogus(0) }))
    expect(collectManifestSignatures(signedWith(entries))).toHaveLength(2 * MAX_MANIFEST_SIGNATURES + 1)
    expect(verifyManifestSignatures(signedWith(entries), [key.publicKeyPem])).toEqual({ ok: true, keyId })
  })

  test("each trusted key verifies a signature once, however many keyIds repeat it", () => {
    const trusted = [generateUpdateSigningKeypair().publicKeyPem, generateUpdateSigningKeypair().publicKeyPem]
    // two distinct values that neither key made: one under 1000 foreign keyIds and under each trusted key's id, and the legacy signature
    const info = signedWith([
      ...Array.from({ length: 1000 }, (_, i) => ({ keyId: foreignId(i), signature: bogus(0) })),
      ...trusted.map(it => ({ keyId: computeUpdateManifestKeyId(it), signature: bogus(0) })),
    ])
    // the verifier imports verify from "crypto": syncBuiltinESMExports hands it the spy, and the original once restored
    const verify = vi.spyOn(nodeCrypto, "verify")
    syncBuiltinESMExports()
    try {
      expect(verifyManifestSignatures(info, trusted)).toEqual({ ok: false })
      expect(verify).toHaveBeenCalledTimes(2 * trusted.length)
    } finally {
      verify.mockRestore()
      syncBuiltinESMExports()
    }
  })

  test("a value that does not decode to 64 bytes is not a signature: it is skipped and not counted", () => {
    // 1 to 32 bytes, 65 bytes, and text that is not base64 (6 bytes)
    const malformed = [
      ...Array.from({ length: 2 * MAX_MANIFEST_SIGNATURES }, (_, i) => Buffer.alloc(i + 1, 1).toString("base64")),
      Buffer.alloc(65, 1).toString("base64"),
      "!!not base64!!",
    ]
    const entries = [
      ...Array.from({ length: MAX_MANIFEST_SIGNATURES - 1 }, (_, i) => ({ keyId: foreignId(i), signature: bogus(i) })),
      // tagged with the trusted key's id, which would put them first
      ...malformed.map(signature => ({ keyId, signature })),
    ]
    expect(verifyManifestSignatures(signedWith(entries), [key.publicKeyPem])).toEqual({ ok: true, keyId })
  })
})

// ── minimumSystemVersion and NSIS web-installer packages ─────────────────────

/** A web-installer manifest the way updateInfoBuilder writes it: `packages[arch].path` is the package basename. */
function makeWebInfo(overrides: Partial<WindowsUpdateInfo> = {}): WindowsUpdateInfo {
  return {
    ...makeInfo({ minimumSystemVersion: "10.0.19041" }),
    packages: {
      x64: { path: "App-1.2.3-x64.nsis.7z", sha512: "p64", size: 5000, blockMapSize: 120, isAdminRightsRequired: true },
      ia32: { path: "App-1.2.3-ia32.nsis.7z", sha512: "p32", size: 4000 },
    },
    ...overrides,
  }
}

describe("canonicalizeForSigning: minimumSystemVersion and packages", () => {
  test("pins the exact wire format (EBUM1) including the minimumSystemVersion and package lines", () => {
    const info = makeWebInfo({ stagingPercentage: 25, minimumSystemVersion: "10.0.22631", releaseNotes: "irrelevant" })
    expect(canonicalizeForSigning(info)).toBe(
      [
        "EBUM1",
        // strings are JSON-quoted (so a value can never contain a raw newline/tab), numbers are bare
        'version:"1.2.3"',
        "staging:25",
        'minimumSystemVersion:"10.0.22631"',
        'file:"App-1.2.3.exe"\t"abc123"\t8123456',
        // packages sorted by arch; unset optional fields are empty columns, isAdminRightsRequired is "1" or ""
        'package:"ia32"\t"App-1.2.3-ia32.nsis.7z"\t"p32"\t4000\t\t',
        'package:"x64"\t"App-1.2.3-x64.nsis.7z"\t"p64"\t5000\t120\t1',
      ].join("\n")
    )
  })

  test("pins the exact wire format for a manifest with neither field: empty minimumSystemVersion line, no package lines", () => {
    // absent optional fields are empty (no JSON encoding is empty, so "absent" is distinct from the empty string "")
    const expected = ["EBUM1", 'version:"1.2.3"', "staging:", "minimumSystemVersion:", 'file:"App-1.2.3.exe"\t"abc123"\t8123456'].join("\n")
    expect(canonicalizeForSigning(makeInfo())).toBe(expected)
    // null / empty `packages` (non-web NSIS manifests, YAML `packages: null`) canonicalize identically
    expect(canonicalizeForSigning({ ...makeInfo(), packages: null } as WindowsUpdateInfo)).toBe(expected)
    expect(canonicalizeForSigning({ ...makeInfo(), packages: {} } as WindowsUpdateInfo)).toBe(expected)
    expect(canonicalizeForSigning({ ...makeInfo(), minimumSystemVersion: undefined })).toBe(expected)
  })

  test("is stable regardless of package (arch key) order", () => {
    const a = makeWebInfo()
    const b = makeWebInfo({ packages: { ia32: a.packages!.ia32, x64: a.packages!.x64 } })
    expect(Object.keys(a.packages!)).not.toEqual(Object.keys(b.packages!))
    expect(canonicalizeForSigning(a)).toBe(canonicalizeForSigning(b))
  })

  test("isAdminRightsRequired is signed as a strict boolean true only", () => {
    const withTrue = canonicalizeForSigning(makeWebInfo())
    const withFalse = canonicalizeForSigning(makeWebInfo({ packages: { ...makeWebInfo().packages, x64: { ...makeWebInfo().packages!.x64, isAdminRightsRequired: false } } }))
    const withUnset = canonicalizeForSigning(makeWebInfo({ packages: { ...makeWebInfo().packages, x64: { ...makeWebInfo().packages!.x64, isAdminRightsRequired: undefined } } }))
    expect(withTrue).not.toBe(withFalse)
    expect(withFalse).toBe(withUnset)
  })

  test("untyped extra package fields (the `file` mirror written by the NSIS target) are not signed", () => {
    const info = makeWebInfo()
    const withFile = makeWebInfo({ packages: { ...info.packages, x64: { ...info.packages!.x64, file: "App-1.2.3-x64.nsis.7z" } as any } })
    expect(canonicalizeForSigning(withFile)).toBe(canonicalizeForSigning(info))
  })

  test("a null package entry does not throw and yields a distinct payload", () => {
    const info = makeWebInfo({ packages: { x64: null as any } })
    expect(() => canonicalizeForSigning(info)).not.toThrow()
    expect(canonicalizeForSigning(info)).toContain('package:"x64"\t\t\t\t\t')
    expect(canonicalizeForSigning(info)).not.toBe(canonicalizeForSigning(makeWebInfo({ packages: {} })))
  })
})

describe("sign / verify: minimumSystemVersion and packages are covered", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  test("verifies a correctly signed web-installer manifest carrying minimumSystemVersion", () => {
    const info = signed(makeWebInfo(), privateKeyPem)
    expect(verifyManifestSignature(info, publicKeyPem)).toBe(true)
    expect(verifyManifestSignatures(info, [publicKeyPem]).ok).toBe(true)
  })

  test.each([
    ["path", { path: "evil.nsis.7z" }],
    ["sha512", { sha512: "EVIL" }],
    ["size", { size: 5001 }],
    ["blockMapSize", { blockMapSize: 121 }],
    ["isAdminRightsRequired", { isAdminRightsRequired: false }],
  ])("rejects a package entry whose %s was tampered", (_field, patch) => {
    const info = signed(makeWebInfo(), privateKeyPem) as WindowsUpdateInfo
    const tampered: WindowsUpdateInfo = { ...info, packages: { ...info.packages, x64: { ...info.packages!.x64, ...patch } } }
    expect(verifyManifestSignature(tampered, publicKeyPem)).toBe(false)
  })

  test("rejects an added package entry", () => {
    const info = signed(makeWebInfo(), privateKeyPem) as WindowsUpdateInfo
    const tampered: WindowsUpdateInfo = { ...info, packages: { ...info.packages, arm64: { path: "App-1.2.3-arm64.nsis.7z", sha512: "evil", size: 1 } } }
    expect(verifyManifestSignature(tampered, publicKeyPem)).toBe(false)
  })

  test("rejects a removed package entry", () => {
    const info = signed(makeWebInfo(), privateKeyPem) as WindowsUpdateInfo
    const { ia32: _dropped, ...rest } = info.packages!
    const tampered: Array<WindowsUpdateInfo> = [
      { ...info, packages: rest },
      { ...info, packages: {} },
      { ...info, packages: null },
    ]
    for (const it of tampered) {
      expect(verifyManifestSignature(it, publicKeyPem)).toBe(false)
    }
  })

  test("rejects a changed, removed or added minimumSystemVersion", () => {
    const withMin = signed(makeInfo({ minimumSystemVersion: "10.0.19041" }), privateKeyPem)
    expect(verifyManifestSignature(withMin, publicKeyPem)).toBe(true)
    expect(verifyManifestSignature({ ...withMin, minimumSystemVersion: "6.1.7601" }, publicKeyPem)).toBe(false)
    const { minimumSystemVersion: _dropped, ...removed } = withMin
    expect(verifyManifestSignature(removed, publicKeyPem)).toBe(false)
    expect(verifyManifestSignature({ ...withMin, minimumSystemVersion: undefined }, publicKeyPem)).toBe(false)

    const without = signed(makeInfo(), privateKeyPem)
    expect(verifyManifestSignature(without, publicKeyPem)).toBe(true)
    expect(verifyManifestSignature({ ...without, minimumSystemVersion: "10.0.19041" }, publicKeyPem)).toBe(false)
  })

  test("a manifest with neither field still signs and verifies", () => {
    const info = signed(makeInfo(), privateKeyPem)
    expect(info.minimumSystemVersion).toBeUndefined()
    expect((info as WindowsUpdateInfo).packages).toBeUndefined()
    expect(verifyManifestSignature(info, publicKeyPem)).toBe(true)
  })
})

// ── injective canonical encoding and signed-manifest shape checks ────────────

/**
 * The forgery reported against the delimiter-based EBUM1 draft: move the original `file:` records into
 * `minimumSystemVersion` (which the updater's OS-version gate fails to parse and ignores), empty `files`, and
 * point the unsigned legacy `path`/`sha512` at attacker-controlled content — all while reusing the signature.
 */
function copilotForgery(original: UpdateInfo): UpdateInfo {
  const fileLines = canonicalizeForSigning(original)
    .split("\n")
    .filter(line => line.startsWith("file:"))
    .join("\n")
  return {
    version: original.version,
    files: [],
    minimumSystemVersion: `\n${fileLines}`,
    path: "https://evil.example/evil.exe",
    sha512: "EVILHASH",
    releaseDate: original.releaseDate,
    signature: original.signature,
    signatures: original.signatures,
  }
}

describe("canonicalizeForSigning is injective", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  test("the files-into-minimumSystemVersion forgery does not reproduce the signed bytes and fails verification", () => {
    const original = multiSigned(makeInfo(), [privateKeyPem])
    const forged = copilotForgery(original)
    expect(canonicalizeForSigning(forged)).not.toBe(canonicalizeForSigning(original))
    expect(verifyManifestSignatures(forged, [publicKeyPem])).toEqual({ ok: false, reason: "files must be a non-empty array" })
    expect(verifyManifestSignature(forged, publicKeyPem)).toBe(false)
  })

  test("a newline or tab inside a value cannot forge a record or field boundary", () => {
    const base = makeInfo()
    // one file whose url spells out two records, vs. two genuine files
    const smuggled = makeInfo({ files: [{ url: 'a.exe"\t"h1"\t1\nfile:"b.exe', sha512: "h2", size: 2 }] })
    const genuine = makeInfo({
      files: [
        { url: "a.exe", sha512: "h1", size: 1 },
        { url: "b.exe", sha512: "h2", size: 2 },
      ],
    })
    expect(canonicalizeForSigning(smuggled)).not.toBe(canonicalizeForSigning(genuine))
    // every encoded line is exactly one record: no raw newline or tab survives inside a value
    for (const info of [smuggled, makeInfo({ version: "1.2.3\nstaging:100" }), makeInfo({ minimumSystemVersion: "10\tx" })]) {
      const lines = canonicalizeForSigning(info).split("\n")
      expect(lines.length).toBe(canonicalizeForSigning(base).split("\n").length)
      expect(lines.every(line => /^(EBUM1|version:|staging:|minimumSystemVersion:|allowCatalogSignature:|file:|package:)/.test(line))).toBe(true)
    }
  })

  test("absent, empty-string and numeric-looking values are all distinct", () => {
    const absent = canonicalizeForSigning(makeInfo())
    const empty = canonicalizeForSigning(makeInfo({ minimumSystemVersion: "" }))
    expect(empty).not.toBe(absent)
    expect(canonicalizeForSigning(makeInfo({ stagingPercentage: 25 }))).not.toBe(canonicalizeForSigning(makeInfo({ stagingPercentage: "25" as any })))
    expect(canonicalizeForSigning(makeInfo({ files: [{ url: "a", sha512: "h", size: 1 }] }))).not.toBe(
      canonicalizeForSigning(makeInfo({ files: [{ url: "a", sha512: "h", size: "1" as any }] }))
    )
    // an explicitly undefined optional field is the same as an absent one (both are "not present")
    expect(canonicalizeForSigning(makeInfo({ files: [{ url: "a", sha512: "h" }] }))).toBe(canonicalizeForSigning(makeInfo({ files: [{ url: "a", sha512: "h", size: undefined }] })))
  })

  test("package arch keys are signed, so a package cannot be re-keyed to another arch", () => {
    const info = makeWebInfo({ packages: { x64: { path: "p.nsis.7z", sha512: "h", size: 1 } } })
    const rekeyed = makeWebInfo({ packages: { arm64: { path: "p.nsis.7z", sha512: "h", size: 1 } } })
    expect(canonicalizeForSigning(info)).not.toBe(canonicalizeForSigning(rekeyed))
  })
})

describe("validateSignedManifestShape", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()

  test("accepts the manifests updateInfoBuilder writes", () => {
    expect(validateSignedManifestShape(makeInfo())).toBeNull()
    expect(validateSignedManifestShape(makeInfo({ stagingPercentage: 10, minimumSystemVersion: "10.0.19041" }))).toBeNull()
    expect(validateSignedManifestShape(makeWebInfo())).toBeNull()
    expect(validateSignedManifestShape({ ...makeInfo(), packages: null } as WindowsUpdateInfo)).toBeNull()
  })

  test.each<[string, Partial<UpdateInfo> | Partial<WindowsUpdateInfo>, RegExp]>([
    ["empty files", { files: [] }, /files must be a non-empty array/],
    ["missing files", { files: undefined as any }, /files must be a non-empty array/],
    ["file without sha512", { files: [{ url: "a.exe" } as any] }, /files\[0\] must have a non-empty string url and sha512/],
    ["file with a non-numeric size", { files: [{ url: "a.exe", sha512: "h", size: "1" as any }] }, /files\[0\]\.size must be a finite number/],
    ["file with an infinite size", { files: [{ url: "a.exe", sha512: "h", size: Infinity }] }, /files\[0\]\.size must be a finite number/],
    ["non-string version", { version: 1.2 as any }, /version must be a non-empty string/],
    ["non-numeric stagingPercentage", { stagingPercentage: "25" as any }, /stagingPercentage must be a finite number/],
    ["NaN stagingPercentage", { stagingPercentage: NaN }, /stagingPercentage must be a finite number/],
    ["infinite stagingPercentage", { stagingPercentage: -Infinity }, /stagingPercentage must be a finite number/],
    ["non-string minimumSystemVersion", { minimumSystemVersion: 10 as any }, /minimumSystemVersion must be a string/],
    ["newline in minimumSystemVersion", { minimumSystemVersion: "\nfile:x" }, /minimumSystemVersion contains a control character/],
    ["tab in a file url", { files: [{ url: "a\tb.exe", sha512: "h", size: 1 }] }, /files\[0\]\.url contains a control character/],
    ["NUL in version", { version: `1.2.3${String.fromCharCode(0)}` }, /version contains a control character/],
    ["DEL in a file sha512", { files: [{ url: "a.exe", sha512: `h${String.fromCharCode(127)}`, size: 1 }] }, /files\[0\]\.sha512 contains a control character/],
    ["null package entry", { packages: { x64: null as any } }, /packages\.x64 must have a non-empty string path and sha512/],
    ["package without sha512", { packages: { x64: { path: "p" } as any } }, /packages\.x64 must have a non-empty string path and sha512/],
    ["package with a non-numeric size", { packages: { x64: { path: "p", sha512: "h", size: "1" as any } } }, /packages\.x64 size and blockMapSize must be finite numbers/],
    ["package with an infinite size", { packages: { x64: { path: "p", sha512: "h", size: Infinity } } }, /packages\.x64 size and blockMapSize must be finite numbers/],
    ["package with a NaN blockMapSize", { packages: { x64: { path: "p", sha512: "h", blockMapSize: NaN } } }, /packages\.x64 size and blockMapSize must be finite numbers/],
    [
      "package with a non-boolean isAdminRightsRequired",
      { packages: { x64: { path: "p", sha512: "h", isAdminRightsRequired: "yes" as any } } },
      /isAdminRightsRequired must be a boolean/,
    ],
    ["control character in a package arch key", { packages: { "x64\n": { path: "p", sha512: "h" } } }, /packages arch key .* contains a control character/],
    ["control character in a package path", { packages: { x64: { path: "p\nq", sha512: "h" } } }, /packages\.x64\.path contains a control character/],
    ["packages as an array", { packages: [] as any }, /packages must be an object keyed by arch/],
  ])("rejects %s", (_name, patch, expected) => {
    const info = { ...makeInfo(), ...patch } as UpdateInfo
    expect(validateSignedManifestShape(info)).toMatch(expected)
    // verification never even reaches the key: the shape problem is the reported reason
    const result = verifyManifestSignatures({ ...info, signature: signUpdateManifest(makeInfo(), privateKeyPem) }, [publicKeyPem])
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(expected)
  })

  test("the signer refuses to sign a manifest the verifier would reject", () => {
    expect(() => signUpdateManifest(makeInfo({ files: [] }), privateKeyPem)).toThrow(/Cannot sign update manifest for version 1.2.3: files must be a non-empty array/)
    expect(() => createUpdateManifestSignatures(makeInfo({ minimumSystemVersion: "\nfile:x" }), [privateKeyPem])).toThrow(/contains a control character/)
    // a well-formed manifest still signs and verifies
    expect(verifyManifestSignature(signed(makeInfo(), privateKeyPem), publicKeyPem)).toBe(true)
  })

  test("a well-formed but wrongly signed manifest reports no shape reason", () => {
    const info = signed(makeInfo(), generateUpdateSigningKeypair().privateKeyPem)
    expect(verifyManifestSignatures(info, [publicKeyPem])).toEqual({ ok: false })
  })

  test("NaN and Infinity, which the signed payload writes alike, are refused by the verifier and the signer", () => {
    const withNaN = makeInfo({ stagingPercentage: NaN })
    const withInfinity = makeInfo({ stagingPercentage: Infinity })
    // one payload for both: the signed form is the EBUM1 wire format every electron-updater verifies
    expect(canonicalizeForSigning(withInfinity)).toBe(canonicalizeForSigning(withNaN))
    const signature = cryptoSign(null, Buffer.from(canonicalizeForSigning(withNaN), "utf8"), createPrivateKey(privateKeyPem)).toString("base64")
    expect(verifyManifestSignatures({ ...withInfinity, signature }, [publicKeyPem])).toEqual({ ok: false, reason: "stagingPercentage must be a finite number" })
    expect(() => signUpdateManifest(withNaN, privateKeyPem)).toThrow(/stagingPercentage must be a finite number/)
  })
})

describe("blockMapUrl is signed only when present", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const BLOCKMAP = "https://cdn.example.com/App-1.2.3.exe.blockmap?X-Amz-Signature=abc"
  const withBlockMapUrl = (blockMapUrl: unknown) => makeInfo({ files: [{ url: "App-1.2.3.exe", sha512: "abc123", size: 8123456, blockMapUrl: blockMapUrl as string }] })

  test("adds a field to the file record; a manifest without it canonicalizes to the same bytes as before", ({ expect }) => {
    expect(canonicalizeForSigning(withBlockMapUrl(BLOCKMAP))).toBe(
      ["EBUM1", 'version:"1.2.3"', "staging:", "minimumSystemVersion:", `file:"App-1.2.3.exe"\t"abc123"\t8123456\t${JSON.stringify(BLOCKMAP)}`].join("\n")
    )
    const without = ["EBUM1", 'version:"1.2.3"', "staging:", "minimumSystemVersion:", 'file:"App-1.2.3.exe"\t"abc123"\t8123456'].join("\n")
    expect(canonicalizeForSigning(makeInfo())).toBe(without)
    expect(canonicalizeForSigning(withBlockMapUrl(undefined))).toBe(without)
    expect(canonicalizeForSigning(withBlockMapUrl(null))).toBe(without)
  })

  test("a signed manifest with a blockMapUrl verifies; a changed, added or removed blockMapUrl does not", ({ expect }) => {
    const info = signed(withBlockMapUrl(BLOCKMAP), privateKeyPem)
    expect(verifyManifestSignatures(info, [publicKeyPem]).ok).toBe(true)

    const files = (blockMapUrl?: string) => [{ ...info.files[0], blockMapUrl }]
    expect(verifyManifestSignatures({ ...info, files: files("https://evil.example.net/App-1.2.3.exe.blockmap") }, [publicKeyPem]).ok).toBe(false)
    expect(verifyManifestSignatures({ ...info, files: files(undefined) }, [publicKeyPem]).ok).toBe(false)

    const plain = signed(makeInfo(), privateKeyPem)
    expect(verifyManifestSignatures(plain, [publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignatures({ ...plain, files: [{ ...plain.files[0], blockMapUrl: BLOCKMAP }] }, [publicKeyPem]).ok).toBe(false)
  })

  test.for<[string, unknown, RegExp]>([
    ["a non-string blockMapUrl", 1, /files\[0\]\.blockMapUrl must be a non-empty string/],
    ["an empty blockMapUrl", "", /files\[0\]\.blockMapUrl must be a non-empty string/],
    ["a control character in blockMapUrl", "a\nb", /files\[0\]\.blockMapUrl contains a control character/],
  ])("the shape check rejects %s", ([_name, blockMapUrl, expected], { expect }) => {
    expect(validateSignedManifestShape(withBlockMapUrl(blockMapUrl))).toMatch(expected)
  })
})

describe("blockMapSha512 is not signed", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  const BLOCKMAP = "https://cdn.example.com/App-1.2.3.exe.blockmap"
  const SHA = "c2hhNTEyIG9mIHRoZSBibG9ja21hcA=="
  const withFields = (fields: { blockMapUrl?: unknown; blockMapSha512?: unknown }) =>
    makeInfo({ files: [{ url: "App-1.2.3.exe", sha512: "abc123", size: 8123456, ...(fields as { blockMapUrl?: string; blockMapSha512?: string }) }] })

  // Every kind of EBUM1 record, with a blockMapSha512 on two files. RELEASED_PAYLOAD is what the canonicalizer of 27.0.0-alpha.15
  // (builder-util-runtime 10.0.0-alpha.14, the verifier of electron-updater 7.0.0-alpha.14; release commit 1b1696b65) produces for
  // this manifest, whose shape check it also passes. No released verifier knows blockMapSha512, so this is the payload they check.
  const released: WindowsUpdateInfo = {
    version: "2.0.0",
    stagingPercentage: 50,
    minimumSystemVersion: "10.0.19041",
    allowCatalogSignature: true,
    files: [
      { url: "Zoë Setup 2.0.0.exe", sha512: "c2V0dXA=", size: 81234567, isAdminRightsRequired: true, blockMapSha512: "bWFwIG9mIHNldHVw" },
      {
        url: "https://cdn.example.com/Zoe-Setup-2.0.0-arm64.exe?sig=a1",
        sha512: "YXJtNjQ=",
        size: 7654321,
        blockMapUrl: "https://cdn.example.com/Zoe-Setup-2.0.0-arm64.exe.blockmap?sig=b2",
        blockMapSha512: "bWFwIG9mIGFybTY0",
      },
      { url: "Zoe-Setup-2.0.0-ia32.exe", sha512: "aWEzMg==", size: 6543210, blockMapUrl: "Zoe-Setup-2.0.0-ia32.exe.blockmap" },
    ],
    packages: {
      x64: { path: "zoe-2.0.0-x64.nsis.7z", sha512: "eDY0", size: 5000, blockMapSize: 120, isAdminRightsRequired: true },
      arm64: { path: "zoe-2.0.0-arm64.nsis.7z", sha512: "YXJt", size: 4000 },
    },
    path: "Zoë Setup 2.0.0.exe",
    sha512: "c2V0dXA=",
    releaseDate: "2026-11-23T00:00:00.000Z",
    releaseNotes: "not signed",
  }
  const RELEASED_PAYLOAD = [
    "EBUM1",
    'version:"2.0.0"',
    "staging:50",
    'minimumSystemVersion:"10.0.19041"',
    "allowCatalogSignature:true",
    'file:"Zoe-Setup-2.0.0-ia32.exe"\t"aWEzMg=="\t6543210\t"Zoe-Setup-2.0.0-ia32.exe.blockmap"',
    'file:"Zoë Setup 2.0.0.exe"\t"c2V0dXA="\t81234567',
    'file:"https://cdn.example.com/Zoe-Setup-2.0.0-arm64.exe?sig=a1"\t"YXJtNjQ="\t7654321\t"https://cdn.example.com/Zoe-Setup-2.0.0-arm64.exe.blockmap?sig=b2"',
    'package:"arm64"\t"zoe-2.0.0-arm64.nsis.7z"\t"YXJt"\t4000\t\t',
    'package:"x64"\t"zoe-2.0.0-x64.nsis.7z"\t"eDY0"\t5000\t120\t1',
  ].join("\n")

  test.for<[string, unknown]>([
    ["a base64 blockMapSha512", SHA],
    ["an empty blockMapSha512", ""],
    ["a non-string blockMapSha512", 1],
    ["a blockMapSha512 with a control character", "a\nb"],
  ])("a file record with %s canonicalizes to the same bytes as the same record without it", ([, blockMapSha512], { expect }) => {
    expect(canonicalizeForSigning(withFields({ blockMapSha512 }))).toBe(canonicalizeForSigning(withFields({})))
    expect(canonicalizeForSigning(withFields({ blockMapUrl: BLOCKMAP, blockMapSha512 }))).toBe(canonicalizeForSigning(withFields({ blockMapUrl: BLOCKMAP })))
  })

  test("pins the EBUM1 payload to the released form: a file record is its url, sha512, size and blockMapUrl when present", ({ expect }) => {
    expect(canonicalizeForSigning(released)).toBe(RELEASED_PAYLOAD)
  })

  test("a manifest with a blockMapSha512 signed by the builder verifies over the released payload, also after the field changes", ({ expect }) => {
    const signatures = createUpdateManifestSignatures(released, [privateKeyPem])
    // what a released verifier checks after its shape check: the signature over the released payload
    expect(cryptoVerify(null, Buffer.from(RELEASED_PAYLOAD, "utf8"), createPublicKey(publicKeyPem), Buffer.from(signatures[0].signature, "base64"))).toBe(true)
    // Ed25519 is deterministic: a released signer, which signs the released payload, writes the same signature
    expect(cryptoSign(null, Buffer.from(RELEASED_PAYLOAD, "utf8"), createPrivateKey(privateKeyPem)).toString("base64")).toBe(signatures[0].signature)

    const info: WindowsUpdateInfo = { ...released, signature: signatures[0].signature, signatures }
    expect(verifyManifestSignatures(info, [publicKeyPem])).toEqual({ ok: true, keyId: computeUpdateManifestKeyId(publicKeyPem) })
    // it can be changed, removed or added after signing; the blockMapUrl next to it stays signed
    const withFirstFile = (file: Partial<UpdateFileInfo>): WindowsUpdateInfo => ({ ...info, files: [{ ...info.files[0], ...file }, ...info.files.slice(1)] })
    expect(verifyManifestSignatures(withFirstFile({ blockMapSha512: "b3RoZXI=" }), [publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignatures(withFirstFile({ blockMapSha512: undefined }), [publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignatures({ ...info, files: info.files.map(it => ({ ...it, blockMapSha512: SHA })) }, [publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignatures(withFirstFile({ blockMapUrl: BLOCKMAP }), [publicKeyPem]).ok).toBe(false)
  })

  test.for<[string, unknown]>([
    ["a non-string value", 1],
    ["an empty value", ""],
    ["a control character", "a\nb"],
  ])("the shape check and the signer, which cover signed fields only, ignore a blockMapSha512 with %s", ([, blockMapSha512], { expect }) => {
    const info = withFields({ blockMapSha512 })
    expect(validateSignedManifestShape(info)).toBeNull()
    expect(verifyManifestSignatures(signed(info, privateKeyPem), [publicKeyPem]).ok).toBe(true)
  })
})

describe("allowCatalogSignature is signed only when true", () => {
  const { publicKeyPem, privateKeyPem } = generateUpdateSigningKeypair()
  // the web-installer manifest of the pinned wire-format test above, and a signature over its EBUM1 payload made with a fixed key
  // before allowCatalogSignature existed: Ed25519 is deterministic, so these bytes prove that such manifests still verify unchanged
  const FIXED_PUBLIC_KEY = "MCowBQYDK2VwAyEAWN6cOonJrZAKnF2bxj6m9JvW182PtEyTY30E2DTwWPQ="
  const FIXED_SIGNATURE = "zUR1FF7UhH10t9i2o7kaHS+ST8rr9rS0bbOw9wDxad0SijUl0rXMoi4RNCyQTHRo5OjZZiowUbX1/o58Y5z5CQ=="
  const FIXED_PAYLOAD = [
    "EBUM1",
    'version:"1.2.3"',
    "staging:25",
    'minimumSystemVersion:"10.0.22631"',
    'file:"App-1.2.3.exe"\t"abc123"\t8123456',
    'package:"ia32"\t"App-1.2.3-ia32.nsis.7z"\t"p32"\t4000\t\t',
    'package:"x64"\t"App-1.2.3-x64.nsis.7z"\t"p64"\t5000\t120\t1',
  ].join("\n")
  const fixedInfo = (allowCatalogSignature?: unknown): WindowsUpdateInfo => {
    const info = makeWebInfo({ stagingPercentage: 25, minimumSystemVersion: "10.0.22631" })
    return allowCatalogSignature === undefined ? info : { ...info, allowCatalogSignature: allowCatalogSignature as boolean }
  }

  test.for<[string, unknown]>([
    ["without the field", undefined],
    ["with false", false],
    ["with null (YAML ~)", null],
  ])("a manifest %s canonicalizes to the same bytes as before, and a signature made before it existed still verifies", ([, value], { expect }) => {
    const info = fixedInfo(value)
    expect(canonicalizeForSigning(info)).toBe(FIXED_PAYLOAD)
    expect(validateSignedManifestShape(info)).toBeNull()
    expect(verifyManifestSignatures({ ...info, signature: FIXED_SIGNATURE }, [FIXED_PUBLIC_KEY]).ok).toBe(true)
  })

  test("true adds one line after minimumSystemVersion, so the signature made without it no longer verifies", ({ expect }) => {
    const lines = FIXED_PAYLOAD.split("\n")
    expect(canonicalizeForSigning(fixedInfo(true))).toBe([...lines.slice(0, 4), "allowCatalogSignature:true", ...lines.slice(4)].join("\n"))
    expect(verifyManifestSignatures({ ...fixedInfo(true), signature: FIXED_SIGNATURE }, [FIXED_PUBLIC_KEY])).toEqual({ ok: false })
    // a plain manifest (no files other than the installer) gets the same line in the same place
    expect(canonicalizeForSigning({ ...makeInfo(), allowCatalogSignature: true } as WindowsUpdateInfo)).toBe(
      ["EBUM1", 'version:"1.2.3"', "staging:", "minimumSystemVersion:", "allowCatalogSignature:true", 'file:"App-1.2.3.exe"\t"abc123"\t8123456'].join("\n")
    )
  })

  test("a manifest signed with true verifies; turning it off, removing it or turning it on after signing does not", ({ expect }) => {
    const withTrue = signed(fixedInfo(true), privateKeyPem)
    expect(verifyManifestSignatures(withTrue, [publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignatures({ ...withTrue, allowCatalogSignature: false } as WindowsUpdateInfo, [publicKeyPem]).ok).toBe(false)
    const { allowCatalogSignature: _removed, ...withoutField } = withTrue as WindowsUpdateInfo
    expect(verifyManifestSignatures(withoutField, [publicKeyPem]).ok).toBe(false)

    const withoutTrue = signed(fixedInfo(), privateKeyPem)
    expect(verifyManifestSignatures(withoutTrue, [publicKeyPem]).ok).toBe(true)
    expect(verifyManifestSignatures({ ...withoutTrue, allowCatalogSignature: true } as WindowsUpdateInfo, [publicKeyPem]).ok).toBe(false)
    // false and absent are the same payload, so switching between them keeps the signature valid
    expect(verifyManifestSignatures({ ...withoutTrue, allowCatalogSignature: false } as WindowsUpdateInfo, [publicKeyPem]).ok).toBe(true)
  })

  test.for<[string, unknown]>([
    ["a string", "true"],
    ["a number", 1],
    ["an object", { enabled: true }],
  ])("the shape check rejects %s, and the signer refuses to sign it", ([, value], { expect }) => {
    const info = fixedInfo(value)
    expect(validateSignedManifestShape(info)).toBe("allowCatalogSignature must be a boolean")
    // the non-boolean value is not signed, so the signature of the plain manifest would match; the shape check rejects it first
    expect(verifyManifestSignatures({ ...info, signature: FIXED_SIGNATURE }, [FIXED_PUBLIC_KEY])).toEqual({ ok: false, reason: "allowCatalogSignature must be a boolean" })
    expect(() => signUpdateManifest(info, privateKeyPem)).toThrow(/allowCatalogSignature must be a boolean/)
  })

  test("the line cannot be smuggled in through another field", ({ expect }) => {
    const smuggled = makeWebInfo({ stagingPercentage: 25, minimumSystemVersion: "10.0.22631\nallowCatalogSignature:true" })
    expect(canonicalizeForSigning(smuggled).split("\n")).not.toContain("allowCatalogSignature:true")
    expect(canonicalizeForSigning(smuggled)).not.toBe(canonicalizeForSigning(fixedInfo(true)))
  })
})
