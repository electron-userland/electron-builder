import { getUploadUrl, vPrefixedTagBesideEmptyPrefix } from "electron-publish/src/gitHubPublisher"
import { afterEach, beforeEach, describe, vi } from "vitest"

test("encodes artifact names in GitHub upload URLs", ({ expect }) => {
  const upload = getUploadUrl("https://uploads.github.com/repos/acme/app/releases/1/assets{?name,label}", "app #1 & stable.zip")

  expect(upload.pathname).toBe("/repos/acme/app/releases/1/assets")
  expect(upload.query).toBe("name=app+%231+%26+stable.zip")
})

// an empty tagNamePrefix tags a release "<version>": announced where the repository shows that its releases are tagged "v<version>"
describe("vPrefixedTagBesideEmptyPrefix", () => {
  beforeEach(() => {
    // the tag variables getCiTag reads, so that the CI that runs these tests decides nothing
    for (const name of ["TRAVIS_TAG", "APPVEYOR_REPO_TAG_NAME", "CIRCLE_TAG", "BITRISE_GIT_TAG", "CI_COMMIT_TAG", "BITBUCKET_TAG", "GITHUB_REF_TYPE", "GITHUB_REF_NAME"]) {
      vi.stubEnv(name, undefined)
    }
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const releases = (...tags: Array<string>) => tags.map(tag_name => ({ tag_name }))

  test("a release of the repository tagged v<version>", ({ expect }) => {
    expect(vPrefixedTagBesideEmptyPrefix("", "1.1.0", releases("v1.0.0", "v0.9.0"))).toBe("v1.0.0")
  })

  test("a CI tag v<version>", ({ expect }) => {
    vi.stubEnv("GITHUB_REF_TYPE", "tag")
    vi.stubEnv("GITHUB_REF_NAME", "v1.1.0")
    expect(vPrefixedTagBesideEmptyPrefix("", "1.1.0", [])).toBe("v1.1.0")
    // the CI tag of another version, or an unprefixed one, says nothing about this release
    expect(vPrefixedTagBesideEmptyPrefix("", "1.2.0", [])).toBeNull()
    vi.stubEnv("GITHUB_REF_NAME", "1.1.0")
    expect(vPrefixedTagBesideEmptyPrefix("", "1.1.0", [])).toBeNull()
  })

  test("releases tagged without a prefix", ({ expect }) => {
    expect(vPrefixedTagBesideEmptyPrefix("", "1.1.0", releases("1.0.0"))).toBeNull()
    // a repository that already has a release without the prefix has moved to unprefixed tags
    expect(vPrefixedTagBesideEmptyPrefix("", "1.2.0", releases("1.1.0", "v1.0.0"))).toBeNull()
  })

  test("a tag that only starts with v", ({ expect }) => {
    expect(vPrefixedTagBesideEmptyPrefix("", "1.1.0", releases("vnext"))).toBeNull()
  })

  test.for([
    { title: "the default prefix", prefix: undefined },
    { title: "a custom prefix", prefix: "app-" },
  ])("$title", ({ prefix }, { expect }) => {
    vi.stubEnv("CI_COMMIT_TAG", "v1.1.0")
    expect(vPrefixedTagBesideEmptyPrefix(prefix, "1.1.0", releases("v1.0.0"))).toBeNull()
  })
})
