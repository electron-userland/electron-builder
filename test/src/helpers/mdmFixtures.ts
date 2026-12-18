import { mkdir, writeFile } from "fs/promises"
import * as path from "path"
import { deflateSync } from "zlib"

// Fixtures for the static MDM checks of `electron-builder verify --mdm`, written without the macOS tools so that the checks run on any host.

export interface XarEntry {
  /** The path inside the archive, e.g. `PackageInfo` or `My.pkg/PackageInfo`; the folders are created. */
  readonly name: string
  readonly content: string
  /** How the entry is stored; pkgbuild stores PackageInfo zlib-compressed (`application/x-gzip`). */
  readonly encoding?: "application/x-gzip" | "application/octet-stream" | "application/x-bzip2"
  /** Stores the content as it is, whatever `encoding` declares. */
  readonly raw?: boolean
}

export interface XarOptions {
  /** Replaces the table of contents the entries make (its XML, compressed as xar does). */
  readonly toc?: string
  /** Replaces the compressed table of contents, e.g. with bytes that are not zlib data. */
  readonly compressedToc?: Buffer
  /** Replaces the header size the header declares (the header written stays 28 bytes). */
  readonly headerSize?: number
  /** Replaces the compressed table of contents size the header declares. */
  readonly tocSize?: bigint
}

interface TocNode {
  readonly name: string
  readonly children: Map<string, TocNode>
  data?: { offset: number; length: number; encoding: string }
}

/** Writes a flat installer package: a xar archive (header, zlib-compressed table of contents, heap) with the given entries. */
export async function writeXarPackage(file: string, entries: ReadonlyArray<XarEntry>, options: XarOptions = {}): Promise<void> {
  const root: TocNode = { name: "", children: new Map() }
  const heap: Array<Buffer> = []
  let heapSize = 0
  for (const entry of entries) {
    const encoding = entry.encoding ?? "application/x-gzip"
    const stored = encoding === "application/x-gzip" && entry.raw !== true ? deflateSync(entry.content) : Buffer.from(entry.content)
    let node = root
    for (const part of entry.name.split("/")) {
      let child = node.children.get(part)
      if (child == null) {
        child = { name: part, children: new Map() }
        node.children.set(part, child)
      }
      node = child
    }
    node.data = { offset: heapSize, length: stored.length, encoding }
    heap.push(stored)
    heapSize += stored.length
  }

  let id = 0
  const toXml = (node: TocNode): string => {
    const type = node.data == null ? "directory" : "file"
    const data =
      node.data == null
        ? ""
        : `<data><length>${node.data.length}</length><offset>${node.data.offset}</offset><size>${node.data.length}</size><encoding style="${node.data.encoding}"/></data>`
    return `<file id="${++id}"><name>${node.name}</name><type>${type}</type>${data}${[...node.children.values()].map(toXml).join("")}</file>`
  }
  const toc = Buffer.from(options.toc ?? `<?xml version="1.0" encoding="UTF-8"?><xar><toc>${[...root.children.values()].map(toXml).join("")}</toc></xar>`)
  const compressedToc = options.compressedToc ?? deflateSync(toc)

  const header = Buffer.alloc(28)
  header.write("xar!", 0, "latin1")
  header.writeUInt16BE(options.headerSize ?? 28, 4)
  header.writeUInt16BE(1, 6)
  header.writeBigUInt64BE(options.tocSize ?? BigInt(compressedToc.length), 8)
  header.writeBigUInt64BE(BigInt(toc.length), 16)
  header.writeUInt32BE(0, 24)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, Buffer.concat([header, compressedToc, ...heap]))
}

/** A PackageInfo as pkgbuild writes it; `relocatable` lists the bundle IDs in its `<relocate>` element. */
export function packageInfo(options: { identifier?: string; installLocation?: string; relocatable?: Array<string> } = {}): string {
  const identifier = options.identifier ?? "com.example.app"
  const relocate = (options.relocatable ?? []).map(id => `<bundle id="${id}"/>`).join("")
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n<pkg-info overwrite-permissions="true" relocatable="false" identifier="${identifier}" postinstall-action="none" version="1.0.0" format-version="2" install-location="${options.installLocation ?? "/Applications"}" auth="root">` +
    `<payload numberOfFiles="3" installKBytes="12"/><bundle path="./My.app" id="${identifier}" CFBundleShortVersionString="1.0.0" CFBundleVersion="1.0.0"/>` +
    `<bundle-version><bundle id="${identifier}"/></bundle-version><upgrade-bundle><bundle id="${identifier}"/></upgrade-bundle><update-bundle/><atomic-update-bundle/>` +
    `<strict-identifier><bundle id="${identifier}"/></strict-identifier><relocate>${relocate}</relocate></pkg-info>`
  )
}

/** A product archive as productbuild writes it: a Distribution and a component package folder with its PackageInfo. */
export function writeProductArchive(file: string, info: string, componentName = "com.example.app.pkg"): Promise<void> {
  return writeXarPackage(file, [
    { name: "Distribution", content: "<installer-gui-script minSpecVersion='1'/>", encoding: "application/octet-stream" },
    { name: `${componentName}/PackageInfo`, content: info },
    { name: `${componentName}/Payload`, content: "payload", encoding: "application/octet-stream" },
  ])
}

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** Writes `<app>/Contents/Info.plist` as an XML property list of string values. */
export async function writeInfoPlist(app: string, values: Record<string, string>): Promise<void> {
  const entries = Object.entries(values)
    .map(([key, value]) => `<key>${escapeXml(key)}</key><string>${escapeXml(value)}</string>`)
    .join("")
  const file = path.join(app, "Contents", "Info.plist")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${entries}</dict></plist>\n`)
}
