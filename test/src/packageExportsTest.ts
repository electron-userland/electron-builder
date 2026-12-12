import * as fs from "fs"
import { createRequire } from "module"
import * as path from "path"

const PACKAGES_DIR = path.join(import.meta.dirname, "../../packages")

// tools and plugins read a package's version and metadata with require("<package>/package.json"), which its `exports` map must allow
test("every published package resolves <package>/package.json", ({ expect }) => {
  const require = createRequire(import.meta.url)
  const names: Array<string> = []
  for (const dir of fs.readdirSync(PACKAGES_DIR)) {
    const file = path.join(PACKAGES_DIR, dir, "package.json")
    if (!fs.existsSync(file)) {
      continue
    }
    const { name, private: isPrivate } = JSON.parse(fs.readFileSync(file, "utf8"))
    if (isPrivate === true) {
      continue
    }
    expect(require.resolve(`${name}/package.json`), name).toBe(fs.realpathSync(file))
    names.push(name)
  }
  expect(names).toContain("electron-builder")
})
