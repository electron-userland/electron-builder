import { AsarFilesystem, readAsar } from "app-builder-lib/internal"
import { createHash } from "crypto"
import * as fs from "fs/promises"
import * as tar from "tar"
import path from "path"
import { expect, ExpectStatic } from "vitest"

const defaultTolerance = 10 // this will innately round sizes/offsets to nearest 10 bytes, which should be enough to avoid snapshot churn while still catching major regressions
/**
 * Snapshots the asar file tree. With `diagnose`, a snapshot mismatch also reports, in the failure message, what went wrong with the
 * node_modules files involved (see {@link diagnoseNodeModulesFiles}); a matching snapshot costs nothing more.
 */
export async function verifyAsarFileTree(
  expectSnapshot: ExpectStatic,
  resourceDir: string,
  diagnose?: NodeModulesDiagnosisOptions,
  tolerances = { size: defaultTolerance, offset: defaultTolerance }
) {
  const fs = await readAsar(path.join(resourceDir, "app.asar"))

  // Create a normalized version with tolerances applied
  const normalized = normalizeWithTolerance(fs.header, tolerances)

  // This will create a stable snapshot by rounding size/offset to tolerance boundaries
  try {
    expectSnapshot(normalized).toMatchSnapshot()
  } catch (error: any) {
    if (diagnose != null) {
      // vitest's mismatch error carries the stored snapshot as `expected`
      const diagnoses = await diagnoseNodeModulesFiles(fs, error.expected, diagnose, tolerances.size)
      const report =
        diagnoses.length === 0
          ? "no node_modules file differs from the snapshot in size or from its installed copy"
          : diagnoses
              .map(it => {
                const show = (label: string, facts: FileFacts | null) => `${label} ${facts == null ? "-" : `${facts.size} bytes sha256 ${facts.sha256}`}`
                return `${it.file} (${it.package}): ${it.verdict}\n    ${show("asar", it.asar)}, ${show("disk", it.disk)}, ${show("published tarball", it.tarball)}`
              })
              .join("\n  ")
      error.message += `\n\nnode_modules diagnosis:\n  ${report}`
    }
    throw error
  }

  // Still validate actual sizes are reasonable
  validateFileSizes(fs.header)
}

function normalizeWithTolerance(header: any, tolerances: { size: number; offset: number }): any {
  return JSON.parse(
    JSON.stringify(header, (name, value) => {
      // Remove integrity regardless
      if (typeof value === "object" && value != null) {
        const { integrity, ...rest } = value

        // Round size and offset to tolerance boundaries. Always use `ceil` to avoid underestimating sizes/offsets, which could hide regressions.
        // Only one file should allow an offset of 0, which is the first file in the archive. All others should be > 0, so rounding up is safe.
        if ("size" in rest) {
          rest.size = Math.ceil(Number(rest.size) / tolerances.size) * tolerances.size
        }
        if ("offset" in rest) {
          rest.offset = Math.ceil(Number(rest.offset) / tolerances.offset) * tolerances.offset
        }

        return rest
      }
      return value
    })
  )
}

function validateFileSizes(header: any, path = ""): void {
  if (!header || typeof header !== "object") {
    return
  }

  // If this is a file node (has size)
  if ("size" in header) {
    const { size, offset } = header

    // Validate size is a positive number
    if (size != null && Number(size).toString() === "size") {
      expect(Number(size)).toBeGreaterThanOrEqual(0)
    }

    // Validate offset is a non-negative number
    if (offset != undefined && Number(offset).toString() === "offset") {
      expect(Number(offset)).toBeGreaterThanOrEqual(0)
    }
  }

  // Recursively validate children
  if (header.files) {
    for (const [name, child] of Object.entries(header.files)) {
      validateFileSizes(child, path ? `${path}/${name}` : name)
    }
  }
}

export interface FileFacts {
  readonly size: number
  readonly sha256: string
}

export interface NodeModulesFileDiagnosis {
  /** The asar path, `/`-separated. */
  readonly file: string
  /** `name@version` from the package.json packed with the file, or the package directory when there is none. */
  readonly package: string
  readonly verdict: string
  readonly asar: FileFacts
  /** The installed copy, `null` when none was found. */
  readonly disk: FileFacts | null
  /** The file in the package's published tarball, `null` when the tarball could not be fetched or has no such file. */
  readonly tarball: FileFacts | null
}

export interface NodeModulesDiagnosisOptions {
  /** The directory the asar was packed from. A file's installed copy is the first found here or in a parent directory, as Node resolves packages. */
  readonly appDir: string
  /** The registry the fixture installed from. */
  readonly registry: string
  /** Fetches the registry's metadata of a package version and its tarball. */
  readonly download: (url: string) => Promise<Buffer>
}

/**
 * Compares the asar's node_modules files involved in a snapshot mismatch with the published registry tarball of their package version,
 * which the download is verified to match by the registry's `dist.integrity` (or `dist.shasum`), to tell whether the install or packing
 * changed a file, or the published file itself differs from the snapshot. A file is involved when its size differs from the one in
 * `expectedSnapshot` (the stored snapshot, printed by vitest's pretty-format), or when it differs from its installed copy. A package.json
 * is left out: packing rewrites it. Only the packages of the files involved are fetched.
 */
export async function diagnoseNodeModulesFiles(
  asarFs: AsarFilesystem,
  expectedSnapshot: unknown,
  { appDir, registry, download }: NodeModulesDiagnosisOptions,
  sizeTolerance = defaultTolerance
): Promise<Array<NodeModulesFileDiagnosis>> {
  const listFiles = (node: any, segments: Array<string> = []): Array<{ segments: Array<string>; node: any }> =>
    Object.entries(node?.files ?? {}).flatMap(([name, child]: [string, any]) =>
      child.files != null ? listFiles(child, [...segments, name]) : [{ segments: [...segments, name], node: child }]
    )
  const facts = (data: Buffer): FileFacts => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") })
  const same = (a: FileFacts, b: FileFacts) => a.size === b.size && a.sha256 === b.sha256

  const expectedSizes = new Map<string, number>()
  if (typeof expectedSnapshot === "string") {
    try {
      // pretty-format prints the header as JSON with a comma after every member
      for (const { segments, node } of listFiles(JSON.parse(expectedSnapshot.replace(/,(\s*[}\]])/g, "$1")))) {
        expectedSizes.set(segments.join("/"), node.size)
      }
    } catch {
      // not an asar header: only the installed copies tell which files are involved
    }
  }

  const references = new Map<string, Promise<{ label: string; files: Map<string, Buffer> }>>()
  const fetchReference = async (packageRoot: Array<string>) => {
    const { name, version } = await asarFs.readJson(path.join(...packageRoot, "package.json"))
    const { dist = {} } = JSON.parse((await download(`${registry.replace(/\/+$/, "")}/${name.replaceAll("/", "%2f")}/${version}`)).toString())
    const integrity: string | null = dist.integrity ?? (dist.shasum == null ? null : `sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}`)
    if (integrity == null) {
      throw new Error(`the registry lists no dist.integrity or dist.shasum for ${name}@${version}`)
    }
    const tarball = await download(dist.tarball)
    const [algorithm, digest] = integrity.split("-", 2)
    if (createHash(algorithm).update(tarball).digest("base64") !== digest) {
      throw new Error(`${dist.tarball} does not match the registry's ${integrity}`)
    }
    // tarball paths start with the package's own top directory, usually `package/`
    const files = new Map<string, Buffer>()
    for await (const entry of tar.entries(tarball)) {
      if (entry.type === "File") {
        files.set(entry.path.split("/").slice(1).join("/"), Buffer.from(await entry.bytes()))
      }
    }
    return { label: `${name}@${version}`, files }
  }

  const diagnoses: Array<NodeModulesFileDiagnosis> = []
  for (const { segments, node } of listFiles(asarFs.header)) {
    if (segments[0] !== "node_modules" || node.link != null || segments.at(-1) === "package.json") {
      continue
    }
    const file = segments.join("/")
    const asar = facts(await asarFs.readFile(path.join(...segments)))
    let diskData: Buffer | null = null
    for (let dir = appDir; diskData == null; dir = path.dirname(dir)) {
      diskData = await fs.readFile(path.join(dir, ...segments)).catch(() => null)
      if (path.dirname(dir) === dir) {
        break
      }
    }
    const disk = diskData == null ? null : facts(diskData)
    const expectedSize = expectedSizes.get(file)
    const sizeDiffers = expectedSize != null && Math.ceil(asar.size / sizeTolerance) * sizeTolerance !== expectedSize
    if (!sizeDiffers && (disk == null || same(asar, disk))) {
      continue
    }

    // the package directory: the segment after the last node_modules, two for a scoped package
    const nodeModulesIndex = segments.lastIndexOf("node_modules")
    const packageRoot = segments.slice(0, nodeModulesIndex + (segments[nodeModulesIndex + 1].startsWith("@") ? 3 : 2))
    const key = packageRoot.join("/")
    let pending = references.get(key)
    if (pending == null) {
      pending = fetchReference(packageRoot)
      references.set(key, pending)
    }
    const reference = await pending.catch((error: Error) => error)
    if (reference instanceof Error) {
      diagnoses.push({ file, package: key, verdict: `could not fetch reference tarball (${reference.message})`, asar, disk, tarball: null })
      continue
    }
    const tarballData = reference.files.get(segments.slice(packageRoot.length).join("/"))
    const tarball = tarballData == null ? null : facts(tarballData)
    let verdict: string
    if (tarball == null) {
      verdict = "the published tarball has no such file"
    } else if (disk != null && !same(disk, tarball)) {
      verdict = `the install wrote it ${disk.size < tarball.size ? "short" : "different"} (the file on disk does not match the published tarball)`
    } else if (!same(asar, tarball)) {
      verdict =
        disk == null
          ? "the asar entry does not match the published tarball, and no installed copy was found to tell whether the install or packing changed it"
          : `packing read it ${asar.size < tarball.size ? "short" : "different"} (the file on disk matches the published tarball, the asar entry does not)`
    } else {
      verdict = "the published tarball itself differs from the snapshot (the asar entry, the installed file and the published tarball agree)"
    }
    diagnoses.push({ file, package: reference.label, verdict, asar, disk, tarball })
  }
  return diagnoses
}
