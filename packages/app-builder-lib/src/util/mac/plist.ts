import { build, parse } from "plist"
import * as fs from "fs/promises"

type PlistValue = string | number | boolean | Date | Uint8Array | PlistObject | PlistValue[]

interface PlistObject {
  [key: string]: PlistValue
}

function sortObjectKeys(obj: PlistValue): PlistValue {
  if (obj === null || typeof obj !== "object") {
    return obj
  }

  // `<data>` parses to a Uint8Array (callers may also pass a Buffer) and `<date>` to a Date. Both are objects, so recursing
  // into them rewrites the bytes as a `<dict>` of integers and the Date as an empty `<dict>` — they must be passed through as-is.
  if (obj instanceof Uint8Array || obj instanceof Date) {
    return obj
  }

  if (Array.isArray(obj)) {
    return obj.map(sortObjectKeys)
  }

  const result: PlistObject = {}
  Object.keys(obj)
    .sort()
    .forEach(key => {
      result[key] = sortObjectKeys(obj[key])
    })
  return result
}

export async function savePlistFile(path: string, data: PlistValue): Promise<void> {
  const sortedData = sortObjectKeys(data)
  const plist = build(sortedData)
  await fs.writeFile(path, plist)
}

export async function parsePlistFile<T>(file: string): Promise<T> {
  const data = await fs.readFile(file, "utf8")
  return parse(data) as T
}

export type { PlistValue, PlistObject }
