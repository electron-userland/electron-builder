import { walk } from "builder-util"
import { hashFile } from "builder-util-runtime"
import { stat } from "fs/promises"
import * as path from "path"

/** What a directory holds: the size and the sha512 of each file by its path relative to the directory, with `/` as the separator. */
export type FileList = ReadonlyMap<string, string>

export interface FileListDiff {
  /** in the expected list only */
  readonly missing: ReadonlyArray<string>
  /** in both lists with another content, or there but not readable */
  readonly changed: ReadonlyArray<string>
  /** in the actual list only */
  readonly unexpected: ReadonlyArray<string>
}

/**
 * Lists every file below `dir`; a directory that does not exist has none. A file that is there but cannot be read (e.g. one that
 * waits for its deletion on Windows) is listed with the error, so that a comparison reports it instead of failing on it.
 */
export async function listFiles(dir: string): Promise<FileList> {
  const result = new Map<string, string>()
  let files: Array<string>
  try {
    files = await walk(dir)
  } catch (error: any) {
    if (error.code === "ENOENT") {
      return result
    }
    throw error
  }
  for (const file of files) {
    let content: string
    try {
      content = `${(await stat(file)).size} bytes, sha512 ${await hashFile(file)}`
    } catch (error: any) {
      content = `not readable: ${error.code ?? error.message}`
    }
    result.set(path.relative(dir, file).split(path.sep).join("/"), content)
  }
  return result
}

export function diffFileLists(expected: FileList, actual: FileList): FileListDiff {
  return {
    missing: [...expected.keys()].filter(it => !actual.has(it)),
    changed: [...expected].filter(([file, content]) => actual.has(file) && actual.get(file) !== content).map(([file]) => file),
    unexpected: [...actual.keys()].filter(it => !expected.has(it)),
  }
}
