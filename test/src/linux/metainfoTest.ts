import { Executables } from "builder-util"
import { LinuxMetainfoConfiguration } from "app-builder-lib/src/options/linuxOptions"
import { clonePlainObjects } from "app-builder-lib/src/platformPackager"
import { deepAssign } from "builder-util-runtime"
import { fpmFormatUsesMetainfo, MetainfoPackager, normalizeMetainfoOption, prepareMetainfoFile, StagedMetainfo } from "app-builder-lib/src/targets/linux/metainfo"
import { chmod, writeFile } from "fs/promises"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

const APP_ID = "com.example.MyApp"
const DESKTOP_ID = "com.example.MyApp.desktop"

interface MetainfoXmlOptions {
  rootName?: string
  type?: string | null
  id?: string | null
  name?: string | null
  summary?: string | null
  metadataLicense?: string | null
  description?: string | null
  launchable?: string | null
}

function metainfoXml({
  rootName = "component",
  type = "desktop-application",
  id = APP_ID,
  name = "My App",
  summary = "Does example things",
  metadataLicense = "CC0-1.0",
  description = "<description><p>A longer description of the application.</p></description>",
  launchable = `<launchable type="desktop-id">${DESKTOP_ID}</launchable>`,
}: MetainfoXmlOptions = {}): string {
  const child = (tag: string, value: string | null) => (value == null ? "" : `<${tag}>${value}</${tag}>`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<${rootName}${type == null ? "" : ` type="${type}"`}>
  ${child("id", id)}
  ${child("name", name)}
  ${child("summary", summary)}
  ${child("metadata_license", metadataLicense)}
  ${description ?? ""}
  ${launchable ?? ""}
</${rootName}>`
}

async function writeFixture(tmpDir: TmpDir, content: string, basename = "fixture.metainfo.xml"): Promise<string> {
  const file = path.join(await tmpDir.createTempDir({ prefix: "metainfo" }), basename)
  await writeFile(file, content)
  return file
}

// appstreamcli is an optional host tool: not installed unless a test installs a stand-in, whatever this machine has
beforeEach(() => {
  vi.spyOn(Executables, "find").mockImplementation(() => null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// stands in for PlatformPackager.getResource, which also looks in the build resources and throws when nothing is found
const fakePackager = (dir = "/") => ({ getResource: vi.fn(async (p: string | null | undefined) => path.resolve(dir, p!)) })
const prepare = (metainfo: string | LinuxMetainfoConfiguration, packager: MetainfoPackager = fakePackager(), expectedDesktopId = DESKTOP_ID, appId = APP_ID) =>
  prepareMetainfoFile({ packager, metainfo, appId, expectedDesktopId })
/** validates the file (an absolute path) as one target of a fresh build */
const validate = (file: string, appId = APP_ID, expectedDesktopId = DESKTOP_ID) => prepare(file, fakePackager(), expectedDesktopId, appId)
const messages = (staged: StagedMetainfo) => staged.warnings.map(it => it.message)

describe("metainfo validation", () => {
  test("valid file passes without warnings", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml())
    expect(await validate(file)).toEqual({
      file,
      installBasename: `${APP_ID}.metainfo.xml`,
      warnings: [],
    })
  })

  test("legacy type alias `desktop` is accepted", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ type: "desktop" }))
    expect((await validate(file)).warnings).toEqual([])
  })

  test("missing file hard-fails", async ({ tmpDir }) => {
    await expect(validate(path.join(await tmpDir.createTempDir(), "does-not-exist.metainfo.xml"))).rejects.toThrowError(/cannot read metainfo file/)
  })

  test("malformed XML hard-fails", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, "<component><id>oops</id></wrong>")
    await expect(validate(file)).rejects.toThrowError(/not well-formed XML/)
  })

  test("root element other than <component> hard-fails", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ rootName: "application" }))
    await expect(validate(file)).rejects.toThrowError(/root element must be <component>, but found <application>/)
  })

  test("missing type attribute hard-fails", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ type: null }))
    await expect(validate(file)).rejects.toThrowError(/"type" attribute must be "desktop-application".*no type attribute/)
  })

  test("wrong type attribute hard-fails", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ type: "console-application" }))
    await expect(validate(file)).rejects.toThrowError(/"type" attribute must be "desktop-application".*"console-application"/)
  })

  test.for([
    ["id", { id: null }],
    ["name", { name: null }],
    ["summary", { summary: null }],
    ["metadata_license", { metadataLicense: null }],
    ["description", { description: null }],
  ] as const)("missing required element <%s> hard-fails", async ([elementName, overrides], { tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml(overrides))
    await expect(validate(file)).rejects.toThrowError(new RegExp(`required element <${elementName}> is missing or empty`))
  })

  test("empty required element hard-fails", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ summary: "   " }))
    await expect(validate(file)).rejects.toThrowError(/required element <summary> is missing or empty/)
  })

  test("description containing only child elements counts as non-empty", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ description: "<description><p>text</p><p>more</p></description>" }))
    expect((await validate(file)).warnings).toEqual([])
  })

  test("errors are accumulated into a single failure", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ type: "web-application", name: null, summary: null }))
    const error = await validate(file).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toMatch(/"type" attribute must be "desktop-application"/)
    expect(message).toMatch(/required element <name> is missing or empty/)
    expect(message).toMatch(/required element <summary> is missing or empty/)
  })

  test("warns when the component id is not reverse-DNS-shaped", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ id: "myapp" }))
    expect((await validate(file, "myapp")).warnings).toEqual([
      {
        fields: { id: "myapp", file: expect.any(String) },
        message: expect.stringMatching(/should be a reverse-DNS identifier/),
      },
    ])
  })

  test("warns when the component id differs from appId", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ id: "com.example.OtherApp" }))
    const staged = await validate(file)
    expect(staged.warnings).toEqual([
      {
        fields: { id: "com.example.OtherApp", appId: APP_ID, file: expect.any(String) },
        message: "metainfo component <id> differs from the configured appId",
      },
    ])
    expect(staged.installBasename).toBe("com.example.OtherApp.metainfo.xml")
  })

  test('warns when <launchable type="desktop-id"> is missing', async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ launchable: null }))
    expect((await validate(file)).warnings).toEqual([
      {
        fields: { expected: DESKTOP_ID, file: expect.any(String) },
        message: expect.stringMatching(/no <launchable type="desktop-id">/),
      },
    ])
  })

  test("warns when the launchable does not match the installed .desktop file", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ launchable: `<launchable type="desktop-id">wrong.desktop</launchable>` }))
    expect((await validate(file)).warnings).toEqual([
      {
        fields: { launchable: "wrong.desktop", expected: DESKTOP_ID, file: expect.any(String) },
        message: 'metainfo <launchable type="desktop-id"> does not match the .desktop file installed by this target',
      },
    ])
  })

  test("launchable matches when any desktop-id launchable is the installed .desktop file", async ({ tmpDir }) => {
    const file = await writeFixture(
      tmpDir,
      metainfoXml({
        launchable: `<launchable type="desktop-id">legacy.desktop</launchable><launchable type="desktop-id">${DESKTOP_ID}</launchable>`,
      })
    )
    expect((await validate(file)).warnings).toEqual([])
  })
})

describe("appstreamcli validate", () => {
  /** installs a stand-in appstreamcli that prints a version and, for `validate`, runs `validateScript` */
  async function installAppstreamCli(tmpDir: TmpDir, validateScript: string): Promise<string> {
    const file = path.join(await tmpDir.createTempDir({ prefix: "appstreamcli" }), "appstreamcli")
    await writeFile(
      file,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "AppStream version: 1.0.3"; exit 0; fi
if [ "$1" = "validate" ] && [ "$2" = "--no-net" ]; then ${validateScript}; fi
echo "unexpected arguments: $*" >&2
exit 2
`
    )
    await chmod(file, 0o755)
    vi.mocked(Executables.find).mockImplementation(name => (name === "appstreamcli" ? file : null))
    return file
  }

  test.skipIf(process.platform === "win32")("reports its findings as a warning, without failing the build", async ({ tmpDir }) => {
    await installAppstreamCli(tmpDir, `echo "E: com.example.MyApp:7: invalid-child-tag-name"; exit 3`)
    const file = await writeFixture(tmpDir, metainfoXml())

    const staged = await validate(file)

    expect(staged.warnings).toEqual([
      {
        fields: { file: expect.any(String), output: expect.stringContaining("invalid-child-tag-name") },
        message: "appstreamcli validate reported issues (non-fatal)",
      },
    ])
    expect(staged.installBasename).toBe(`${APP_ID}.metainfo.xml`)
  })

  test.skipIf(process.platform === "win32")("adds no warning when the file passes", async ({ tmpDir }) => {
    await installAppstreamCli(tmpDir, `echo "Validation was successful."; exit 0`)
    const file = await writeFixture(tmpDir, metainfoXml())

    expect((await validate(file)).warnings).toEqual([])
  })

  test.skipIf(process.platform === "win32")("is not run with validate: false", async ({ tmpDir }) => {
    await installAppstreamCli(tmpDir, `echo "E: must not run"; exit 3`)
    const file = await writeFixture(tmpDir, metainfoXml())

    expect((await prepare({ file, validate: false })).warnings).toEqual([])
  })

  test("is skipped when it is not installed", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml())

    expect((await validate(file)).warnings).toEqual([])
    expect(Executables.find).toHaveBeenCalledWith("appstreamcli")
  })

  // found at its location but broken: the external check is skipped, it never fails the build
  test("is skipped when it does not run", async ({ tmpDir }) => {
    const missing = path.join(await tmpDir.createTempDir({ prefix: "appstreamcli" }), "appstreamcli")
    vi.mocked(Executables.find).mockImplementation(name => (name === "appstreamcli" ? missing : null))
    const file = await writeFixture(tmpDir, metainfoXml())

    expect((await validate(file)).warnings).toEqual([])
  })
})

describe("normalizeMetainfoOption", () => {
  test("string and object forms", () => {
    expect(normalizeMetainfoOption(null)).toBeNull()
    expect(normalizeMetainfoOption(undefined)).toBeNull()
    expect(normalizeMetainfoOption("a.metainfo.xml")).toEqual({ file: "a.metainfo.xml", validate: true })
    expect(normalizeMetainfoOption({ file: "a.metainfo.xml" })).toEqual({ file: "a.metainfo.xml", validate: true })
    expect(normalizeMetainfoOption({ file: "a.metainfo.xml", validate: false })).toEqual({ file: "a.metainfo.xml", validate: false })
  })

  // what deepAssign produces for `linux.metainfo: "a.xml"` + `appImage.metainfo: { validate: false }`: the object replaces the string
  test("object without file is rejected", () => {
    expect(() => normalizeMetainfoOption({ validate: false } as any)).toThrowError(/metainfo.file is required/)
  })

  test("blank string is rejected with a configuration error, not a TypeError", () => {
    for (const value of ["", "   "]) {
      expect(() => normalizeMetainfoOption(value)).toThrowError(/metainfo must name a file when it is a string/)
    }
  })
})

// what PlatformPackager.getOptionsForTarget does for each Linux target: merge config.linux with config.<target>
describe("per-target metainfo overrides", () => {
  const optionsForTarget = (linux: any, targetOptions?: any): any => deepAssign({}, clonePlainObjects(linux), targetOptions ?? {})

  test("an object override does not mutate the shared linux options or leak into other targets", () => {
    const linux = {
      metainfo: { file: "build/app.metainfo.xml", validate: true },
    }

    const flatpak = optionsForTarget(linux, { metainfo: { validate: false } })
    expect(flatpak.metainfo).toEqual({ file: "build/app.metainfo.xml", validate: false })

    // the override must have been merged into the target's own object, not into config.linux.metainfo itself
    expect(linux.metainfo).toEqual({ file: "build/app.metainfo.xml", validate: true })

    // a target without an override resolves the original values, through an object of its own
    const deb = optionsForTarget(linux)
    expect(deb.metainfo).toEqual({ file: "build/app.metainfo.xml", validate: true })
    expect(deb.metainfo).not.toBe(linux.metainfo)

    const appImage = optionsForTarget(linux, {
      metainfo: { file: "build/appimage.appdata.xml" },
    })
    expect(appImage.metainfo).toEqual({ file: "build/appimage.appdata.xml", validate: true })
    expect(linux.metainfo).toEqual({ file: "build/app.metainfo.xml", validate: true })
  })

  test("the string and null forms replace the platform value", () => {
    const linux = { metainfo: { file: "build/app.metainfo.xml" } }
    expect(optionsForTarget(linux, { metainfo: null }).metainfo).toBeNull()
    expect(optionsForTarget(linux, { metainfo: "other.xml" }).metainfo).toBe("other.xml")
    expect(linux.metainfo).toEqual({ file: "build/app.metainfo.xml" })
  })
})

describe("fpmFormatUsesMetainfo", () => {
  test.each(["deb", "rpm", "pacman", "apk"])("%s stages the file", format => {
    expect(fpmFormatUsesMetainfo(format)).toBe(true)
  })

  test.each(["freebsd", "p5p", "sh"])("%s does not", format => {
    expect(fpmFormatUsesMetainfo(format)).toBe(false)
  })
})

describe("prepareMetainfoFile", () => {
  test("resolves the configured path through the packager", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml(), "resolved.metainfo.xml")
    const packager = fakePackager(path.dirname(file))
    await prepare({ file: "resolved.metainfo.xml" }, packager)
    expect(packager.getResource).toHaveBeenCalledWith("resolved.metainfo.xml")
    expect((await prepare("resolved.metainfo.xml", packager)).file).toBe(file)
  })

  test("normalizes a .metainfo.xml basename that differs from the component id", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml(), "myapp.metainfo.xml")
    const staged = await prepare(file)
    expect(staged).toEqual({ file, installBasename: "com.example.MyApp.metainfo.xml", warnings: [] })
  })

  // the flatpak target does not use installBasename: it always installs the file as <flatpak id>.metainfo.xml, the only name
  // flatpak-builder composes AppStream data from (see flatpakBundleTest.ts for the related flatpak-builder version gate)
  test("keeps a basename ending in .appdata.xml (AppImageHub convention) without warning about the choice", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml(), "myapp.appdata.xml")
    expect(await prepare(file)).toEqual({ file, installBasename: "myapp.appdata.xml", warnings: [] })
  })

  test("normalizes any other basename to <component-id>.metainfo.xml", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml(), "metainfo-source.xml")
    const staged = await prepare(file)
    expect(staged.installBasename).toBe("com.example.MyApp.metainfo.xml")
    expect(staged.file).toBe(file)
  })

  test("invalid file fails the build", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, `<component type="web-application"><id>x</id></component>`, "invalid.metainfo.xml")
    await expect(prepare(file)).rejects.toThrowError(/Invalid AppStream metainfo file.*validate: false/s)
  })

  test("validate: false skips the validator but still stages", async ({ tmpDir }) => {
    // would hard-fail validation on several counts (wrong type, missing required elements)
    const file = await writeFixture(tmpDir, `<component type="web-application"><id>x.y</id></component>`, "broken.appdata.xml")
    expect(await prepare({ file, validate: false })).toEqual({ file, installBasename: "broken.appdata.xml", warnings: [] })
  })

  test("with validation disabled the component id is still read for the installed name", async ({ tmpDir }) => {
    // the id would draw the differs-from-appId and missing-launchable warnings if it were validated
    const file = await writeFixture(tmpDir, metainfoXml({ id: "org.other.Thing", launchable: null }), "some-name.xml")
    expect(await prepare({ file, validate: false })).toEqual({ file, installBasename: "org.other.Thing.metainfo.xml", warnings: [] })
  })

  test("with validation disabled and an unparseable file, falls back to appId for the installed name", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, "not xml at all <<<", "some-other-name.xml")
    const staged = await prepare({ file, validate: false })
    expect(staged.installBasename).toBe(`${APP_ID}.metainfo.xml`)
  })

  test("component id producing a path-escaping file name is rejected", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ id: "../../evil.id" }), "traversal.xml")
    await expect(prepare({ file, validate: false })).rejects.toThrowError(/invalid file name/)
  })

  test("component id with a backslash is rejected", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ id: "com.example\\MyApp" }), "backslash.xml")
    await expect(prepare({ file, validate: false })).rejects.toThrowError(/invalid file name/)
  })

  test("relative metainfo path is resolved by the packager, an absolute one is used as-is", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml(), "abs.metainfo.xml")
    expect((await prepare(file, fakePackager("/elsewhere"))).file).toBe(file)
  })

  test("warnings are logged once per packager across targets and archs", async ({ tmpDir }) => {
    const file = await writeFixture(tmpDir, metainfoXml({ id: "myapp", launchable: null }), "repeated.xml")
    const packager = fakePackager()
    const all = [/reverse-DNS identifier/, /differs from the configured appId/, /no <launchable type="desktop-id">/]

    // e.g. deb x64, deb arm64 and rpm x64: same app id and .desktop name
    const first = await prepare(file, packager)
    expect(messages(first)).toEqual(all.map(it => expect.stringMatching(it)))
    expect((await prepare(file, packager)).warnings).toEqual([])
    expect((await prepare(file, packager)).warnings).toEqual([])

    // a target with a different .desktop name (e.g. flatpak) gets its own launchable warning
    expect(messages(await prepare(file, packager, "other.desktop"))).toEqual([expect.stringMatching(/no <launchable type="desktop-id">/)])

    // another packager (another build) warns again
    expect(messages(await prepare(file, fakePackager()))).toEqual(all.map(it => expect.stringMatching(it)))
  })
})
