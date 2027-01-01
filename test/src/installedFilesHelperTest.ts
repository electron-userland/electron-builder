import { mkdir, symlink, writeFile } from "fs/promises"
import * as path from "path"
import { diffFileLists, listFiles } from "./helpers/installedFiles"

// The comparison of an installed app with its build output (msiInstall.e2e.ts), which must not miss a difference.

const NOTHING = { missing: [], changed: [], unexpected: [] }

test("a missing, a changed and an unexpected file are told apart", async ({ expect, tmpDir }) => {
  const root = await tmpDir.createTempDir({ prefix: "file-list" })
  const built = path.join(root, "built")
  const installed = path.join(root, "installed")
  for (const dir of [built, installed]) {
    await mkdir(path.join(dir, "resources", "native"), { recursive: true })
    await writeFile(path.join(dir, "app.exe"), "exe")
    // the same size in both: only the hash tells them apart once one of them changes
    await writeFile(path.join(dir, "resources", "native", "a.dll"), "v1")
  }
  expect([...(await listFiles(built)).keys()].sort()).toEqual(["app.exe", "resources/native/a.dll"])
  expect(diffFileLists(await listFiles(built), await listFiles(installed))).toEqual(NOTHING)

  await writeFile(path.join(installed, "resources", "native", "a.dll"), "v2")
  await writeFile(path.join(built, "resources", "new.dll"), "")
  await writeFile(path.join(installed, "old.dll"), "")
  expect(diffFileLists(await listFiles(built), await listFiles(installed))).toEqual({
    missing: ["resources/new.dll"],
    changed: ["resources/native/a.dll"],
    unexpected: ["old.dll"],
  })
})

test("a directory that does not exist has no files", async ({ expect, tmpDir }) => {
  const root = await tmpDir.createTempDir({ prefix: "file-list" })
  await writeFile(path.join(root, "app.exe"), "exe")

  const none = await listFiles(path.join(root, "absent"))
  expect(none.size).toBe(0)
  expect(diffFileLists(await listFiles(root), none)).toEqual({ ...NOTHING, missing: ["app.exe"] })
})

// a link to nothing stands in for a file that Windows lists and does not open
test.ifNotWindows("a file that cannot be read is changed, not missing", async ({ expect, tmpDir }) => {
  const root = await tmpDir.createTempDir({ prefix: "file-list" })
  const file = path.join(root, "app.exe")
  await symlink(path.join(root, "absent"), file)

  const actual = await listFiles(root)
  expect(actual.get("app.exe")).toBe("not readable: ENOENT")
  expect(diffFileLists(new Map([["app.exe", "3 bytes"]]), actual)).toEqual({ ...NOTHING, changed: ["app.exe"] })
})
