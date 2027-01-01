import { parseXml } from "builder-util-runtime"
import { expect, test } from "vitest"

test("preserves adjacent text and CDATA segments", () => {
  const root = parseXml("<root>before<![CDATA[middle]]>after</root>")

  expect(root.value).toBe("beforemiddleafter")
  expect(root.isCData).toBe(true)
})

test("rejects duplicate attributes on the same element", () => {
  expect(() => parseXml('<release id="one" id="two"/>')).toThrow("Duplicate attribute: id")
})

test("scopes attribute names to their element and preserves case", () => {
  const release = parseXml('<feed id="feed"><release id="one" ID="two"><![CDATA[notes]]></release></feed>').element("release")

  expect(release.attribute("id")).toBe("one")
  expect(release.attribute("ID")).toBe("two")
  expect(release.value).toBe("notes")
  expect(release.isCData).toBe(true)
})

test("rejects an unclosed document", () => {
  expect(() => parseXml("<root>")).toThrow()
})

test.each(["", " \t\n", "<!-- comment -->"])("rejects a document without a root element: %j", data => {
  expect(() => parseXml(data)).toThrow(expect.objectContaining({ code: "ERR_XML_MISSED_ELEMENT", message: "No root element" }))
})
