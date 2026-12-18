import chromiumPickleJs from "chromium-pickle-js"
import { Zip, type ZipInputFile } from "fflate"
import { createReadStream, createWriteStream } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import * as path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { constants, crc32, createDeflateRaw } from "node:zlib"
import { type AsarContentUnit, parseAsarContentUnits } from "../asar/asarAlign.js"

// fflate writes only the single-entry seed. Leave room for worst-case DEFLATE expansion,
// descriptors and the central directory under its classic ZIP limit. 7-Zip owns the final ZIP64 archive.
const maxSeedInputSize = 4_000_000_000
const largeMemberSize = 1024 * 1024

/** Create the existing ZIP entry that 7-Zip will copy when it adds the rest of the signed bundle. */
export async function seedMacUpdateZip(outFile: string, archiveRoot: string, asarPath: string): Promise<string | null> {
  const relative = path.relative(archiveRoot, asarPath)
  if (!relative || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || /[?*]/.test(relative) || relative.normalize("NFC") !== relative) {
    return null
  }
  const stat = await lstat(asarPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error
    }
    return null
  })
  if (!stat?.isFile() || stat.size < largeMemberSize || stat.size >= maxSeedInputSize || (await realpath(asarPath)) !== path.join(await realpath(archiveRoot), relative)) {
    return null
  }
  // DOS dates in the seed must be representable. Keep the regular archiver for unusual timestamps.
  if (stat.mtime.getFullYear() < 1980 || stat.mtime.getFullYear() > 2099) {
    return null
  }
  // Bound the allocation in the ASAR parser, including for prepackaged apps with opaque or padded archives.
  const handle = await open(asarPath, "r")
  let units: Array<AsarContentUnit>
  let contentStart: number
  try {
    const prefix = Buffer.alloc(8)
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0)
    const headerSize = prefix.readUInt32LE(4)
    if (bytesRead !== prefix.length || prefix.readUInt32LE(0) !== 4 || headerSize > Math.min(64 * 1024 * 1024, stat.size - prefix.length)) {
      return null
    }
    const header = Buffer.alloc(headerSize)
    if ((await handle.read(header, 0, headerSize, prefix.length)).bytesRead !== headerSize) {
      throw new Error(`Unexpected end of ASAR header: ${asarPath}`)
    }
    contentStart = prefix.length + headerSize
    // Some prepackaged apps use a custom header inside the standard framing. Preserve those files verbatim.
    try {
      units = parseAsarContentUnits(chromiumPickleJs.createFromBuffer(header).createIterator().readString())
    } catch {
      return null
    }
  } finally {
    await handle.close()
  }

  const asarSize = stat.size
  const cuts = new Set<number>([contentStart, stat.size])
  let hasLargeMember = false
  for (const unit of units) {
    if (unit.size >= largeMemberSize) {
      const start = contentStart + unit.offset
      const end = start + unit.size
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < contentStart || end > stat.size) {
        return null
      }
      cuts.add(start)
      cuts.add(end)
      hasLargeMember = true
    }
  }
  if (!hasLargeMember) {
    return null
  }

  // A Unix mode, as 7-Zip writes on macOS and Linux. Windows reports 0o666 for any writable file: the ZIP is for macOS, where
  // that would make app.asar world-writable, so it gets the usual 0o644 there.
  const mode = process.platform === "win32" ? 0o100644 : stat.mode
  const member: ZipInputFile = { filename: relative.split(path.sep).join("/"), compression: 8, os: 3, attrs: mode << 16, mtime: stat.mtime, size: 0, crc: 0 }
  async function* records() {
    const chunks: Array<Uint8Array> = []
    const zip = new Zip((error, chunk) => {
      if (error) {
        throw error
      }
      chunks.push(chunk)
    })
    zip.add(member)
    let start = 0
    for (const end of [...cuts].sort((a, b) => a - b)) {
      async function* input() {
        for await (const buffer of createReadStream(asarPath, { start, end: end - 1 })) {
          member.crc = crc32(buffer, member.crc)
          member.size += buffer.length
          yield buffer
        }
      }
      // Every non-final piece ends on a byte boundary with BFINAL clear. Concatenating them
      // produces one ordinary method-8 stream, readable by existing Mac updaters.
      const deflate = createDeflateRaw({ level: 6, finishFlush: end === asarSize ? constants.Z_FINISH : constants.Z_FULL_FLUSH })
      for await (const compressed of Readable.from(input()).compose(deflate)) {
        member.ondata!(null, compressed, false)
        yield* chunks.splice(0)
      }
      start = end
    }
    if (member.size !== asarSize) {
      throw new Error(`ASAR size changed while creating the update ZIP: ${asarPath}`)
    }
    member.ondata!(null, Buffer.alloc(0), true)
    zip.end()
    yield* chunks
  }

  await pipeline(records(), createWriteStream(outFile, { flags: "wx" }))
  return relative
}
