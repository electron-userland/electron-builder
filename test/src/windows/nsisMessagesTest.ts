import { nsisTemplatesDir } from "app-builder-lib/src/targets/win/nsis/nsisUtil"
import * as fs from "fs/promises"
import { load as yamlLoad } from "js-yaml"
import * as path from "path"

// An unquoted YAML \n stays a literal backslash and n, which NSIS renders on screen.
describe("NSIS message templates", () => {
  test("translation values do not contain a literal backslash", async ({ expect }) => {
    for (const fileName of ["messages.yml", "assistedMessages.yml"]) {
      const content = await fs.readFile(path.join(nsisTemplatesDir, fileName), "utf8")
      const messages = yamlLoad(content) as Record<string, Record<string, unknown>>
      for (const [id, translations] of Object.entries(messages)) {
        for (const [lang, value] of Object.entries(translations)) {
          expect(value, `${id}.${lang}`).not.toContain("\\")
        }
      }
    }
  })
})
