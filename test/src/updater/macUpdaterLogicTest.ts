import { CancellationToken } from "builder-util-runtime"
import { MacUpdater } from "electron-updater/internal"
import { EventEmitter } from "events"
import { describe, expect, test } from "vitest"
import { mockForNodeRequire } from "vitest-mock-commonjs"
import type { ResolvedUpdateFileInfo } from "electron-updater/src/types"
import { TestAppAdapter } from "../helpers/TestAppAdapter.js"

// MacUpdater is in skipPerOSTests.darwin (requires live Electron), but
// filterFilesForArch is a protected static with no Electron dependency — it
// can be called directly via (MacUpdater as any).filterFilesForArch without
// constructing an instance.

function filterFilesForArch(files: ResolvedUpdateFileInfo[], isArm64Mac: boolean): ResolvedUpdateFileInfo[] {
  return (MacUpdater as any).filterFilesForArch(files, isArm64Mac)
}

function makeFile(filename: string): ResolvedUpdateFileInfo {
  return {
    url: new URL(`https://example.com/${filename}`),
    info: { url: filename, sha512: "abc", size: 1024 },
  }
}

describe("MacUpdater.filterFilesForArch", () => {
  test("arm64 Mac with arm64 files: only arm64 files returned", () => {
    const files = [makeFile("app-x64.zip"), makeFile("app-arm64.zip")]
    const result = filterFilesForArch(files, true)
    expect(result).toHaveLength(1)
    expect(result[0].info.url).toBe("app-arm64.zip")
  })

  test("x64 Mac: arm64 files are filtered out", () => {
    const files = [makeFile("app-x64.zip"), makeFile("app-arm64.zip")]
    const result = filterFilesForArch(files, false)
    expect(result).toHaveLength(1)
    expect(result[0].info.url).toBe("app-x64.zip")
  })

  test("arm64 Mac with no arm64 files: all files returned unchanged", () => {
    // isArm64Mac=true but files.some(isArm64File) is false → else branch → filter arm64 out (none present)
    const files = [makeFile("app-x64.zip"), makeFile("app-universal.zip")]
    const result = filterFilesForArch(files, true)
    expect(result).toHaveLength(2)
    expect(result.map(f => f.info.url)).toEqual(["app-x64.zip", "app-universal.zip"])
  })

  test("x64 Mac with only non-arm64 files: all returned", () => {
    const files = [makeFile("app-x64.zip"), makeFile("app-universal.zip")]
    expect(filterFilesForArch(files, false)).toHaveLength(2)
  })

  test("arm64 detected via info.url field (not URL pathname)", () => {
    const file: ResolvedUpdateFileInfo = {
      url: new URL("https://example.com/download"),
      info: { url: "release-arm64.zip", sha512: "abc", size: 100 },
    }
    expect(filterFilesForArch([file], false)).toHaveLength(0) // x64 → arm64 excluded
    expect(filterFilesForArch([file], true)).toHaveLength(1) // arm64 → arm64 kept
  })

  test("arm64 detected via URL pathname (not info.url)", () => {
    const file: ResolvedUpdateFileInfo = {
      url: new URL("https://example.com/releases/v1/app-arm64.zip"),
      info: { url: "app.zip", sha512: "abc", size: 100 },
    }
    expect(filterFilesForArch([file], false)).toHaveLength(0)
    expect(filterFilesForArch([file], true)).toHaveLength(1)
  })

  // a private GitHub release asset is downloaded from its API URL (`/repos/<owner>/<repo>/releases/assets/<id>`), so a repository named for
  // arm64, like a feed whose base path is, puts arm64 in the URL of every file
  test("arm64 in a directory that every file's URL path has is not the file's arch", () => {
    const asset = (id: number, name: string): ResolvedUpdateFileInfo => ({
      url: new URL(`https://api.github.com/repos/acme/app-arm64-builds/releases/assets/${id}`),
      info: { url: name, sha512: "abc", size: 100 },
    })
    const files = [asset(2001, "app-1.1.0-mac.zip"), asset(2002, "app-1.1.0-arm64-mac.zip")]
    expect(filterFilesForArch(files, false).map(f => f.info.url)).toEqual(["app-1.1.0-mac.zip"])
    expect(filterFilesForArch(files, true).map(f => f.info.url)).toEqual(["app-1.1.0-arm64-mac.zip"])
  })

  // the update info is parsed without a schema, so a url that is not a string (YAML reads `url: 1.1` as a number) names no arch
  test("a url that is not a string is not read", () => {
    const file: ResolvedUpdateFileInfo = {
      url: new URL("https://example.com/arm64-builds/1.1"),
      info: { url: 1.1 as any, sha512: "abc", size: 100 },
    }
    expect(filterFilesForArch([file], false)).toEqual([file])
  })

  // a custom provider may resolve the zips of one name in its update info to per-arch directories: a directory that differs between files is their arch
  test("arm64 in a directory that differs between files is the file's arch", () => {
    const zip = (directory: string): ResolvedUpdateFileInfo => ({
      url: new URL(`https://cdn.example.com/releases/${directory}/app-1.1.0-mac.zip`),
      info: { url: "app-1.1.0-mac.zip", sha512: "abc", size: 100 },
    })
    const files = [zip("arm64"), zip("x64")]
    expect(filterFilesForArch(files, false)).toEqual([files[1]])
    expect(filterFilesForArch(files, true)).toEqual([files[0]])
  })

  // a channel file may list absolute URLs: a directory that all of them have, here one named for arm64, is the arch of none of the files
  test("arm64 in a directory of every file's absolute URL is not the file's arch", () => {
    const zip = (name: string): ResolvedUpdateFileInfo => {
      const url = `https://cdn.example.com/acme-arm64/${name}`
      return { url: new URL(url), info: { url, sha512: "abc", size: 100 } }
    }
    const files = [zip("app-1.1.0-mac.zip"), zip("app-1.1.0-arm64-mac.zip")]
    expect(filterFilesForArch(files, false)).toEqual([files[0]])
    expect(filterFilesForArch(files, true)).toEqual([files[1]])
  })
})

// the macOS updater downloads only the zip of an update: a file of another type is never downloaded in its place
test("MacUpdater finds no update file in an update without a zip", async context => {
  mockForNodeRequire("electron", { autoUpdater: new EventEmitter() })
  const updater = new MacUpdater(undefined, new TestAppAdapter("1.0.0", await context.tmpDir.getTempDir({ prefix: "mac-updater-file-type" })))
  updater.logger = null
  const files = [makeFile("TestApp-1.1.0-mac.tar.gz"), makeFile("TestApp-1.1.0.dmg")]
  const error = await (updater as any)
    .doDownloadUpdate({
      updateInfoAndProvider: { info: { version: "1.1.0", files: files.map(it => it.info), path: "", sha512: "", releaseDate: "" }, provider: { resolveFiles: () => files } },
      requestHeaders: {},
      cancellationToken: new CancellationToken(),
    })
    .then(
      () => null,
      (e: Error) => e
    )
  expect(error).toMatchObject({ code: "ERR_UPDATER_ZIP_FILE_NOT_FOUND" })
  expect(error.message).toMatch(/ See https:\/\/www\.electron\.build\/docs\/migration\/v27-runtime-changes#update-file-type$/)
})
