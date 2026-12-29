import { CancellationToken, HttpError } from "builder-util-runtime"
import { httpExecutor } from "builder-util"
import { GitlabPublisher, PublishContext } from "electron-publish"
import { beforeEach, describe, test, vi } from "vitest"
import { GitlabTestFixtures } from "./GitlabTestFixtures.js"

// Mock the HTTP executor to avoid real network calls
vi.mock("builder-util", async () => {
  const actual = await vi.importActual("builder-util")
  return {
    ...actual,
    httpExecutor: {
      doApiRequest: vi.fn(),
      request: vi.fn(),
    },
  }
})

describe("GitLab Publisher - Unit Tests", () => {
  let publishContext: PublishContext

  beforeEach(() => {
    publishContext = {
      cancellationToken: new CancellationToken(),
      progress: null,
    }
    vi.clearAllMocks()
  })

  describe("Configuration", () => {
    describe("Authentication", () => {
      test("should throw error for missing token", ({ expect }) => {
        const env = GitlabTestFixtures.setupTestEnvironment()

        try {
          delete process.env.GITLAB_TOKEN

          expect(() => {
            new GitlabPublisher(
              publishContext,
              {
                provider: "gitlab",
                projectId: GitlabTestFixtures.PROJECTS.valid,
              },
              GitlabTestFixtures.VERSIONS.valid
            )
          }).toThrow(GitlabTestFixtures.ERROR_PATTERNS.missingToken)
        } finally {
          env.restore()
        }
      })
    })

    describe("Project Configuration", () => {
      test("should handle string project ID", ({ expect }) => {
        const publisher = new GitlabPublisher(
          publishContext,
          GitlabTestFixtures.createOptions({
            projectId: GitlabTestFixtures.PROJECTS.stringFormat,
          }),
          GitlabTestFixtures.VERSIONS.valid
        )

        expect(publisher.toString()).toContain(GitlabTestFixtures.PROJECTS.stringFormat)
      })

      test("should handle numeric project ID", ({ expect }) => {
        const publisher = new GitlabPublisher(
          publishContext,
          GitlabTestFixtures.createOptions({
            projectId: GitlabTestFixtures.PROJECTS.numericFormat,
          }),
          GitlabTestFixtures.VERSIONS.valid
        )

        expect(publisher.toString()).toContain(String(GitlabTestFixtures.PROJECTS.numericFormat))
      })
    })

    describe("Version Handling", () => {
      test("should reject version starting with 'v'", ({ expect }) => {
        expect(() => {
          new GitlabPublisher(publishContext, GitlabTestFixtures.createOptions(), GitlabTestFixtures.VERSIONS.invalidWithV)
        }).toThrow(GitlabTestFixtures.ERROR_PATTERNS.invalidVersion)
      })

      test("should accept valid version", ({ expect }) => {
        const publisher = new GitlabPublisher(publishContext, GitlabTestFixtures.createOptions(), GitlabTestFixtures.VERSIONS.valid)

        expect(publisher.toString()).toContain(GitlabTestFixtures.VERSIONS.valid)
      })

      test("should accept version with build metadata", ({ expect }) => {
        const publisher = new GitlabPublisher(publishContext, GitlabTestFixtures.createOptions(), GitlabTestFixtures.VERSIONS.validWithBuild)

        expect(publisher.toString()).toContain(GitlabTestFixtures.VERSIONS.validWithBuild)
      })

      test("should handle vPrefixedTagName option", ({ expect }) => {
        const publisherWithPrefix = new GitlabPublisher(
          publishContext,
          GitlabTestFixtures.createOptions({
            vPrefixedTagName: true,
          }),
          GitlabTestFixtures.VERSIONS.valid
        )

        const publisherWithoutPrefix = new GitlabPublisher(
          publishContext,
          GitlabTestFixtures.createOptions({
            vPrefixedTagName: false,
          }),
          GitlabTestFixtures.VERSIONS.valid
        )

        expect(publisherWithPrefix.toString()).toContain("GitLab")
        expect(publisherWithoutPrefix.toString()).toContain("GitLab")
      })
    })

    describe("Host Configuration", () => {
      test("should use default host", ({ expect }) => {
        const publisher = new GitlabPublisher(publishContext, GitlabTestFixtures.createOptions(), GitlabTestFixtures.VERSIONS.valid)

        expect(publisher.toString()).toContain("GitLab")
      })

      test("should use custom host", ({ expect }) => {
        const publisher = new GitlabPublisher(
          publishContext,
          GitlabTestFixtures.createOptions({
            host: GitlabTestFixtures.HOSTS.custom,
          }),
          GitlabTestFixtures.VERSIONS.valid
        )

        expect(publisher.toString()).toContain("GitLab")
      })

      test("should use enterprise host", ({ expect }) => {
        const publisher = new GitlabPublisher(
          publishContext,
          GitlabTestFixtures.createOptions({
            host: GitlabTestFixtures.HOSTS.enterprise,
          }),
          GitlabTestFixtures.VERSIONS.valid
        )

        expect(publisher.toString()).toContain("GitLab")
      })
    })
  })

  describe("Publisher String Representation", () => {
    test("should return meaningful string representation", ({ expect }) => {
      const publisher = new GitlabPublisher(
        publishContext,
        GitlabTestFixtures.createOptions({
          projectId: "test-project",
        }),
        "1.2.3"
      )

      const str = publisher.toString()
      expect(str).toContain("GitLab")
      expect(str).toContain("test-project")
      expect(str).toContain("1.2.3")
    })
  })

  describe("Upload Target Configuration", () => {
    test("should default to project_upload method", ({ expect }) => {
      const publisher = new GitlabPublisher(publishContext, GitlabTestFixtures.createOptions(), GitlabTestFixtures.VERSIONS.valid)

      expect(publisher.toString()).toContain("GitLab")
    })

    test("should accept generic_package upload target", ({ expect }) => {
      const publisher = new GitlabPublisher(
        publishContext,
        GitlabTestFixtures.createOptions({
          uploadTarget: "generic_package",
        }),
        GitlabTestFixtures.VERSIONS.valid
      )

      expect(publisher.toString()).toContain("GitLab")
    })

    test("should accept custom timeout", ({ expect }) => {
      const publisher = new GitlabPublisher(
        publishContext,
        GitlabTestFixtures.createOptions({
          timeout: 60000,
        }),
        GitlabTestFixtures.VERSIONS.valid
      )

      expect(publisher.toString()).toContain("GitLab")
    })
  })

  describe("Provider Name", () => {
    test("should return correct provider name", ({ expect }) => {
      const publisher = new GitlabPublisher(publishContext, GitlabTestFixtures.createOptions(), GitlabTestFixtures.VERSIONS.valid)

      expect(publisher.providerName).toBe("gitlab")
    })
  })

  describe("Existing Release Lookup", () => {
    // `GET /releases` returns the 20 newest releases; `GET /releases/:tag_name` returns one, or 404
    function serveReleases(tags: string[]) {
      vi.mocked(httpExecutor.request).mockImplementation((options: any) => {
        if (options.method === "POST") {
          return Promise.reject(new Error("Release already exists"))
        }
        const [, resource, tag] = /\/projects\/[^/]+(\/releases(?:\/([^/]+))?)?$/.exec(options.path)!
        if (resource == null) {
          return Promise.resolve(JSON.stringify({ default_branch: "main" }))
        }
        if (tag == null) {
          return Promise.resolve(JSON.stringify(tags.slice(0, 20).map(tag_name => ({ tag_name }))))
        }
        const found = tags.find(it => it === decodeURIComponent(tag))
        return found == null ? Promise.reject(new HttpError(404)) : Promise.resolve(JSON.stringify({ tag_name: found }))
      })
    }

    const newerTags = Array.from({ length: 30 }, (_, i) => `v2.0.${30 - i}`)
    const createPublisher = (version: string) => new GitlabPublisher(publishContext, GitlabTestFixtures.createOptions({ token: "secret" }), version)
    const requests = () => vi.mocked(httpExecutor.request).mock.calls.map(([options]: any[]) => options)

    test("should reuse a release older than the 20 newest ones", async ({ expect }) => {
      serveReleases([...newerTags, "v1.0.0+build.1"])

      await expect(createPublisher("1.0.0+build.1")._release.value).resolves.toEqual({ tag_name: "v1.0.0+build.1" })
      expect(requests().map(it => it.path)).toEqual([`/api/v4/projects/${GitlabTestFixtures.PROJECTS.valid}/releases/v1.0.0%2Bbuild.1`])
    })

    test("should create the release when the tag has none", async ({ expect }) => {
      serveReleases(newerTags)

      await expect(createPublisher("1.0.0")._release.value).rejects.toThrow("Release already exists")
      expect(requests().filter(it => it.method === "POST")).toHaveLength(1)
    })

    test("should not create a release when the lookup fails", async ({ expect }) => {
      vi.mocked(httpExecutor.request).mockRejectedValue(new HttpError(403))

      await expect(createPublisher("1.0.0")._release.value).rejects.toThrow("Forbidden")
      expect(requests().filter(it => it.method === "POST")).toHaveLength(0)
    })
  })
})
