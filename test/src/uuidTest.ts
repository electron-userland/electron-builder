import { UUID } from "builder-util-runtime"
import { describe, expect, it } from "vitest"

const V5 = "6ba7b812-9dad-51d1-80b4-00c04fd430c8"

describe("UUID", () => {
  it("prints a UUID made from a string as that string", () => {
    const uuid = new UUID(V5)
    expect(uuid.toString()).toBe(V5)
    expect(uuid.inspect()).toBe(`UUID v5 ${V5}`)
  })

  it("prints a UUID made from bytes as its string form", () => {
    const uuid = new UUID(UUID.parse(V5))
    expect(uuid.toString()).toBe(V5)
    expect(uuid.inspect()).toBe(`UUID v5 ${V5}`)
  })

  it("prints the nil UUID, which has no version, made from a string or from bytes", () => {
    const nilUuid = "00000000-0000-0000-0000-000000000000"
    expect(new UUID(nilUuid).toString()).toBe(nilUuid)
    expect(new UUID(Buffer.alloc(16)).toString()).toBe(nilUuid)
  })

  it("rejects a value that is not a UUID", () => {
    expect(() => new UUID("not-a-uuid")).toThrow("not a UUID")
  })
})
