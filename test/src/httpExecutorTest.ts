import { expect, test, describe, vi } from "vitest"
import { type ApiRequestOptions, CancellationToken, type CrossOriginHeaderPolicy, type CrossOriginHop, DigestTransform, HttpError, HttpExecutor } from "builder-util-runtime"
import { filterHeaders, hashSensitiveValue, queryParameterNamesForLog, REDACTED_VALUE, safeStringifyJson, urlWithoutQuery } from "builder-util-runtime/internal"
import { addSensitiveFieldPattern, createDefaultCrossOriginHeaderPolicy, detectSha512Encoding, isSensitiveFieldName } from "builder-util-runtime/src/httpExecutor"
import { createHash } from "crypto"
import { createRequire } from "module"
import * as path from "path"
import { EventEmitter } from "events"
import { OutgoingHttpHeaders, RequestOptions } from "http"
import { Readable, Writable } from "stream"
import { pipeline } from "stream/promises"
import * as http from "http"

interface DebugModule {
  log: (...args: Array<unknown>) => void
  enable: (namespaces: string) => void
  disable: () => string
}

describe("HttpExecutor.prepareRedirectUrlOptions", () => {
  describe("basic functionality", () => {
    test("should configure new options from redirect URL", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        port: "443",
        path: "/repos/owner/repo/releases/latest",
        headers: {
          "User-Agent": "test-agent",
        },
      }

      const redirectUrl = "https://api.github.com/repos/owner/repo/releases/12345"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.protocol).toBe("https:")
      expect(result.hostname).toBe("api.github.com")
      expect(result.path).toBe("/repos/owner/repo/releases/12345")
      expect(result.headers?.["User-Agent"]).toBe("test-agent")
    })

    test("should handle relative redirect URLs", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        port: "443",
        path: "/repos/owner/repo/releases/latest",
      }

      const redirectUrl = "/repos/owner/repo/releases/12345"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.protocol).toBe("https:")
      expect(result.hostname).toBe("api.github.com")
      expect(result.path).toBe("/repos/owner/repo/releases/12345")
    })

    test("should handle absolute redirect URLs with different domains", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/latest",
      }

      const redirectUrl = "https://objects.githubusercontent.com/github-production-release-asset-12345/asset.zip"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.protocol).toBe("https:")
      expect(result.hostname).toBe("objects.githubusercontent.com")
      expect(result.path).toBe("/github-production-release-asset-12345/asset.zip")
    })

    // ElectronHttpExecutor.createRequest moves a `Host` header to `host`, which Electron's net prefers over `hostname`
    for (const [label, redirectUrl, hostname] of [
      ["another host", "https://bucket.example.net/app.exe?X-Amz-Signature=abc", "bucket.example.net"],
      ["the same host", "/files/app.exe", "feed.example.com"],
    ] as const) {
      test(`a redirect to ${label} is sent to the redirect target, not to the original \`host\``, () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "feed.example.com",
          host: "my-bucket.s3.amazonaws.com",
          path: "/updates/app.exe",
          headers: { authorization: "Bearer secret" },
        }

        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result).not.toHaveProperty("host")
        expect(result.hostname).toBe(hostname)
        // the original options are not changed
        expect(originalOptions.host).toBe("my-bucket.s3.amazonaws.com")
      })
    }
  })

  describe("authorization header handling", () => {
    test("should preserve authorization header for same-origin redirects", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/latest",
        headers: {
          authorization: "Bearer token123",
        },
      }

      const redirectUrl = "https://api.github.com/repos/owner/repo/releases/12345"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.headers?.authorization).toBe("Bearer token123")
    })

    test("should strip authorization header for cross-origin redirects", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/latest",
        headers: {
          authorization: "Bearer token123",
        },
      }

      const redirectUrl = "https://objects.githubusercontent.com/asset.zip"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.headers?.authorization).toBeUndefined()
    })

    test("should preserve other headers when stripping authorization", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/latest",
        headers: {
          authorization: "Bearer token123",
          "User-Agent": "test-agent",
          Accept: "application/json",
        },
      }

      const redirectUrl = "https://objects.githubusercontent.com/asset.zip"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.headers?.authorization).toBeUndefined()
      expect(result.headers?.["User-Agent"]).toBe("test-agent")
      expect(result.headers?.["Accept"]).toBe("application/json")
    })

    test("should handle missing authorization header gracefully", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/latest",
        headers: {
          "User-Agent": "test-agent",
        },
      }

      const redirectUrl = "https://objects.githubusercontent.com/asset.zip"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.headers?.["User-Agent"]).toBe("test-agent")
      expect(result.headers?.authorization).toBeUndefined()
    })

    test("should handle missing headers gracefully", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/latest",
      }

      const redirectUrl = "https://objects.githubusercontent.com/asset.zip"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("objects.githubusercontent.com")
    })
  })

  describe("cross-origin detection", () => {
    describe("hostname comparison", () => {
      test("should treat same hostname as same-origin", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "api.github.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://api.github.com/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should treat different hostname as cross-origin", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "api.github.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://objects.githubusercontent.com/asset.zip"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBeUndefined()
      })

      test("should perform case-insensitive hostname comparison", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "API.GitHub.COM",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://api.github.com/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should treat case-different hostnames as same-origin", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "api.github.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://API.GITHUB.COM/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })
    })

    describe("protocol comparison", () => {
      test("should treat same protocol as same-origin (with same hostname)", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should treat different protocol as cross-origin", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "http://example.com/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBeUndefined()
      })

      test("should allow HTTP->HTTPS upgrade on standard ports", () => {
        const originalOptions: RequestOptions = {
          protocol: "http:",
          hostname: "example.com",
          port: "80",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com:443/secure/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should allow HTTP->HTTPS upgrade with implicit standard ports", () => {
        const originalOptions: RequestOptions = {
          protocol: "http:",
          hostname: "example.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com/secure/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should not allow HTTPS->HTTP downgrade", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "http://example.com/insecure/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBeUndefined()
      })
    })

    describe("port comparison", () => {
      test("should treat same explicit ports as same-origin", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          port: "8443",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com:8443/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should treat different ports as cross-origin", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          port: "8443",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com:9443/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBeUndefined()
      })

      test("should treat implicit default ports as equivalent to explicit", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          port: "443",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should treat implicit default port as equivalent to explicit (HTTP)", () => {
        const originalOptions: RequestOptions = {
          protocol: "http:",
          hostname: "example.com",
          port: "80",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "http://example.com/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should treat explicit port as equivalent to implicit default", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com:443/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBe("Bearer token123")
      })

      test("should handle non-standard ports correctly", () => {
        const originalOptions: RequestOptions = {
          protocol: "https:",
          hostname: "example.com",
          port: "8080",
          headers: { authorization: "Bearer token123" },
        }

        const redirectUrl = "https://example.com:443/different/path"
        const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

        expect(result.headers?.authorization).toBeUndefined()
      })
    })
  })

  describe("real-world scenarios", () => {
    test("should handle GitHub API to GitHub assets redirect", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/assets/12345",
        headers: { authorization: "token ghp_123456789" },
      }

      const redirectUrl = "https://objects.githubusercontent.com/github-production-release-asset-12345/asset.zip?X-Amz-Algorithm=AWS4-HMAC-SHA256"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("objects.githubusercontent.com")
      expect(result.headers?.authorization).toBeUndefined()
      expect(result.path).toContain("github-production-release-asset-12345")
    })

    test("should handle GitHub API to release-assets.githubusercontent.com redirect", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/repos/owner/repo/releases/assets/12345",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://release-assets.githubusercontent.com/asset.zip"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("release-assets.githubusercontent.com")
      expect(result.headers?.authorization).toBeUndefined()
    })

    test("should handle Azure Blob Storage redirect", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "releases.myapp.com",
        path: "/download/v1.0.0/app.zip",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://myappstorage.blob.core.windows.net/releases/v1.0.0/app.zip?sv=2020-08-04&ss=b"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("myappstorage.blob.core.windows.net")
      expect(result.headers?.authorization).toBeUndefined()
      expect(result.path).toContain("releases/v1.0.0/app.zip")
    })

    test("should handle AWS S3 redirect", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.myapp.com",
        path: "/releases/latest/download",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://mybucket.s3.amazonaws.com/releases/v1.0.0/app.zip?AWSAccessKeyId=AKIA123"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("mybucket.s3.amazonaws.com")
      expect(result.headers?.authorization).toBeUndefined()
    })

    test("should preserve authorization for same-service redirects", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.github.com",
        path: "/user",
        headers: { authorization: "token ghp_123456789" },
      }

      const redirectUrl = "https://api.github.com/user/12345"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("api.github.com")
      expect(result.headers?.authorization).toBe("token ghp_123456789")
    })
  })

  describe("edge cases", () => {
    test("should handle URLs with query parameters", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.example.com",
        path: "/endpoint?param=value",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://cdn.example.com/asset.zip?token=abc&expires=123"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("cdn.example.com")
      expect(result.path).toBe("/asset.zip?token=abc&expires=123")
      expect(result.headers?.authorization).toBeUndefined()
    })

    test("should handle URLs with fragments", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "api.example.com",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://api.example.com/endpoint#section"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("api.example.com")
      expect(result.path).toBe("/endpoint")
      expect(result.headers?.authorization).toBe("Bearer token123")
    })

    test("should handle URLs with userinfo (should be ignored in comparison)", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "example.com",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://user:pass@example.com/secure/path"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("example.com")
      expect(result.headers?.authorization).toBe("Bearer token123")
    })

    test("should handle IPv6 addresses", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "[::1]",
        port: "8443",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://[::1]:8443/different/path"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("[::1]")
      expect(result.headers?.authorization).toBe("Bearer token123")
    })

    test("should handle empty path", () => {
      const originalOptions: RequestOptions = {
        protocol: "https:",
        hostname: "example.com",
        headers: { authorization: "Bearer token123" },
      }

      const redirectUrl = "https://example.com"
      const result = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)

      expect(result.hostname).toBe("example.com")
      expect(result.path).toBe("/")
      expect(result.headers?.authorization).toBe("Bearer token123")
    })
  })
})

describe("HttpExecutor.isCrossOriginRedirect", () => {
  const testCases: Array<{ name: string; url1: string; url2: string; expected: boolean }> = [
    {
      name: "should be false for same hostname, protocol, and port",
      url1: "https://example.com/path",
      url2: "https://example.com/other",
      expected: false,
    },
    {
      name: "should be true for different hostname",
      url1: "https://example.com/path",
      url2: "https://api.example.com/path",
      expected: true,
    },
    {
      name: "should be true for different protocol",
      url1: "https://example.com/path",
      url2: "http://example.com/path",
      expected: true,
    },
    {
      name: "should be true for different port",
      url1: "https://example.com:8080/path",
      url2: "https://example.com:9090/path",
      expected: true,
    },
    {
      name: "should be false for implicit vs explicit default port",
      url1: "https://example.com/path",
      url2: "https://example.com:443/path",
      expected: false,
    },
    {
      name: "should be false for case-insensitive hostname",
      url1: "https://EXAMPLE.com/path",
      url2: "https://example.com/path",
      expected: false,
    },
    {
      name: "SPECIAL CASE: should be false for http -> https upgrade with default ports",
      url1: "http://example.com/path",
      url2: "https://example.com/path",
      expected: false,
    },
    {
      name: "SPECIAL CASE: should be false for http -> https upgrade with explicit default ports",
      url1: "http://example.com:80/path",
      url2: "https://example.com:443/path",
      expected: false,
    },
    {
      name: "SPECIAL CASE: should be true for http -> https upgrade with non-default ports",
      url1: "http://example.com:8080/path",
      url2: "https://example.com:8443/path",
      expected: true,
    },
  ]

  for (const tc of testCases) {
    test(tc.name, () => {
      const url1 = new URL(tc.url1)
      const url2 = new URL(tc.url2)
      // @ts-ignore
      const result = HttpExecutor.isCrossOriginRedirect(url1, url2)
      expect(result).toBe(tc.expected)
    })
  }
})

describe("HttpExecutor error handling", () => {
  test("should throw an error if hostname is missing and authorization header is present", () => {
    const originalOptions: RequestOptions = {
      protocol: "https:",
      path: "/some/path",
      headers: {
        authorization: "Bearer token123",
      },
    }
    const redirectUrl = "https://example.com/redirect"
    expect(() => HttpExecutor.prepareRedirectUrlOptions(redirectUrl, originalOptions)).toThrow("Missing hostname in request options")
  })
})

describe("sensitive header stripping", () => {
  const crossOriginRedirect = "https://cdn.example.com/asset.zip"
  const sameOriginRedirect = "https://gitlab.example.com/other/path"

  const baseOptions = (headers: Record<string, string>): RequestOptions => ({
    protocol: "https:",
    hostname: "gitlab.example.com",
    path: "/api/v4/projects/1/releases",
    headers,
  })

  test("should strip PRIVATE-TOKEN on cross-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(crossOriginRedirect, baseOptions({ "PRIVATE-TOKEN": "glpat-secret" }))
    expect(result.headers?.["PRIVATE-TOKEN"]).toBeUndefined()
  })

  test("should strip mixed-case Authorization on cross-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(crossOriginRedirect, baseOptions({ Authorization: "Bearer token123" }))
    expect(result.headers?.["Authorization"]).toBeUndefined()
    expect(result.headers?.["authorization"]).toBeUndefined()
  })

  test("should strip AUTHORIZATION (all-caps) on cross-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(crossOriginRedirect, baseOptions({ AUTHORIZATION: "Bearer token123" }))
    expect(result.headers?.["AUTHORIZATION"]).toBeUndefined()
  })

  test("should strip X-Api-Key on cross-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(crossOriginRedirect, baseOptions({ "X-Api-Key": "mykey" }))
    expect(result.headers?.["X-Api-Key"]).toBeUndefined()
  })

  test("should strip X-Auth-Token on cross-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(crossOriginRedirect, baseOptions({ "X-Auth-Token": "mytoken" }))
    expect(result.headers?.["X-Auth-Token"]).toBeUndefined()
  })

  test("should strip multiple sensitive headers in a single cross-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(
      crossOriginRedirect,
      baseOptions({
        "PRIVATE-TOKEN": "glpat-secret",
        Authorization: "Bearer token123",
        "X-Api-Key": "apikey",
        "User-Agent": "electron-builder",
        Accept: "application/json",
      })
    )
    expect(result.headers?.["PRIVATE-TOKEN"]).toBeUndefined()
    expect(result.headers?.["Authorization"]).toBeUndefined()
    expect(result.headers?.["X-Api-Key"]).toBeUndefined()
    // non-sensitive headers survive
    expect(result.headers?.["User-Agent"]).toBe("electron-builder")
    expect(result.headers?.["Accept"]).toBe("application/json")
  })

  test("should preserve PRIVATE-TOKEN on same-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(sameOriginRedirect, baseOptions({ "PRIVATE-TOKEN": "glpat-secret" }))
    expect(result.headers?.["PRIVATE-TOKEN"]).toBe("glpat-secret")
  })

  test("should preserve mixed-case Authorization on same-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(sameOriginRedirect, baseOptions({ Authorization: "Bearer token123" }))
    expect(result.headers?.["Authorization"]).toBe("Bearer token123")
  })

  test("should strip underscore variants on cross-origin redirect", () => {
    const result = HttpExecutor.prepareRedirectUrlOptions(
      crossOriginRedirect,
      baseOptions({
        PRIVATE_TOKEN: "glpat-secret",
        X_API_KEY: "mykey",
        X_Auth_Token: "mytoken",
        X_CSRF_TOKEN: "csrf",
      })
    )
    expect(result.headers?.["PRIVATE_TOKEN"]).toBeUndefined()
    expect(result.headers?.["X_API_KEY"]).toBeUndefined()
    expect(result.headers?.["X_Auth_Token"]).toBeUndefined()
    expect(result.headers?.["X_CSRF_TOKEN"]).toBeUndefined()
  })
})

describe("HttpExecutor.crossOriginHeaders", () => {
  const feedUrl = new URL("https://feed.example.com/updates/")
  const cdnUrl = new URL("https://cdn.example.net/app.exe")
  const credentialHeaders = () => ({
    Authorization: "Bearer token123",
    "PRIVATE-TOKEN": "glpat-secret",
    "X-Api-Key": "apikey",
    Cookie: "session=1",
    "User-Agent": "electron-builder",
    accept: "*/*",
  })
  // the default policy of an HttpExecutor without its own (electron-builder's publishers)
  const defaultPolicy: CrossOriginHeaderPolicy = (headers, hop) => new NodeExecutor().crossOriginHeaderPolicy(headers, hop)

  test("the default policy sends another origin only the headers that carry no credential", ({ expect }) => {
    expect(HttpExecutor.crossOriginHeaders(credentialHeaders(), null, { from: feedUrl, to: cdnUrl }, defaultPolicy)).toEqual({ "User-Agent": "electron-builder", accept: "*/*" })
  })

  test("returns the same headers for a same-origin URL without calling the policy", ({ expect }) => {
    const headers = credentialHeaders()
    const policy = vi.fn(() => ({}))
    expect(HttpExecutor.crossOriginHeaders(headers, null, { from: feedUrl, to: new URL("https://feed.example.com/other/app.exe") }, policy)).toBe(headers)
    expect(policy).not.toHaveBeenCalled()
  })

  test("passes the policy a copy of the headers and the hop, and does not mutate its input", ({ expect }) => {
    const headers = credentialHeaders()
    const received: Array<[OutgoingHttpHeaders, CrossOriginHop]> = []
    HttpExecutor.crossOriginHeaders(headers, null, { from: feedUrl, to: cdnUrl }, (copy, hop) => {
      received.push([{ ...copy }, hop])
      delete copy.Authorization
      return copy
    })
    expect(received).toEqual([[credentialHeaders(), { from: feedUrl, to: cdnUrl }]])
    expect(headers).toEqual(credentialHeaders())
  })

  test("adds back the own headers the policy left out, and keeps the value of one it kept", ({ expect }) => {
    const headers = { Authorization: "Bearer t", Accept: "application/json", range: "bytes=0-9" }
    const own = { accept: "*/*", range: "bytes=0-9" }
    expect(HttpExecutor.crossOriginHeaders(headers, own, { from: feedUrl, to: cdnUrl }, () => ({}))).toEqual(own)
    expect(HttpExecutor.crossOriginHeaders(headers, own, { from: feedUrl, to: cdnUrl }, () => ({ Accept: "application/json" }))).toEqual({
      Accept: "application/json",
      range: "bytes=0-9",
    })
  })

  test("what the policy throws fails the call", ({ expect }) => {
    const error = new Error("not allowed")
    expect(() =>
      HttpExecutor.crossOriginHeaders(credentialHeaders(), null, { from: feedUrl, to: cdnUrl }, () => {
        throw error
      })
    ).toThrow(error)
  })

  test("another port on the same host is cross-origin", ({ expect }) => {
    const result = HttpExecutor.crossOriginHeaders(credentialHeaders(), null, { from: feedUrl, to: new URL("https://feed.example.com:8443/app.exe") }, defaultPolicy)
    expect(result.Authorization).toBeUndefined()
  })

  test("https → http on the same host is cross-origin", ({ expect }) => {
    const result = HttpExecutor.crossOriginHeaders(credentialHeaders(), null, { from: feedUrl, to: new URL("http://feed.example.com/updates/app.exe") }, defaultPolicy)
    expect(result.Authorization).toBeUndefined()
    expect(result["PRIVATE-TOKEN"]).toBeUndefined()
  })

  test("http → https upgrade on the same host is the same origin (same rule as a redirect)", ({ expect }) => {
    const headers = credentialHeaders()
    expect(
      HttpExecutor.crossOriginHeaders(headers, null, { from: new URL("http://feed.example.com/updates/"), to: new URL("https://feed.example.com/updates/app.exe") }, defaultPolicy)
    ).toBe(headers)
  })

  test("a __proto__ key in the headers does not change the prototype of the result", ({ expect }) => {
    const headers = JSON.parse(`{"__proto__": {"Authorization": "Bearer token123"}, "accept": "*/*"}`)
    const result = HttpExecutor.crossOriginHeaders(headers, null, { from: feedUrl, to: cdnUrl }, received => received)
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect(result.Authorization).toBeUndefined()
    expect(result).toEqual({ accept: "*/*" })
  })
})

describe("HttpExecutor.prepareRedirectUrlOptions with a cross-origin header policy", () => {
  const options = (): ApiRequestOptions => ({
    protocol: "https:",
    hostname: "feed.example.com",
    path: "/updates/app.exe",
    headers: { Authorization: "Bearer t", "X-Tenant": "acme", "User-Agent": "my-app", "Cache-Control": "max-age=0", accept: "application/json", range: "bytes=0-9" },
    ownHeaders: { accept: "*/*", range: "bytes=0-9" },
  })

  test("a cross-origin redirect sends what the policy keeps, the own headers and the default User-Agent and Cache-Control", ({ expect }) => {
    const policy = vi.fn(() => ({}))
    const result = HttpExecutor.prepareRedirectUrlOptions("https://cdn.example.net/app.exe", options(), policy)
    expect(policy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ "X-Tenant": "acme" }), {
      from: new URL("https://feed.example.com/updates/app.exe"),
      to: new URL("https://cdn.example.net/app.exe"),
    })
    expect(result.headers).toEqual({ accept: "*/*", range: "bytes=0-9", "User-Agent": "electron-builder", "Cache-Control": "no-cache" })
    expect(result.ownHeaders).toEqual({ accept: "*/*", range: "bytes=0-9" })
  })

  test("a same-origin redirect keeps every header without calling the policy", ({ expect }) => {
    const policy = vi.fn(() => ({}))
    const result = HttpExecutor.prepareRedirectUrlOptions("/other/app.exe", options(), policy)
    expect(policy).not.toHaveBeenCalled()
    expect(result.headers).toMatchObject({ Authorization: "Bearer t", "X-Tenant": "acme", "User-Agent": "my-app", accept: "application/json" })
  })

  test("what the policy throws fails the redirect", ({ expect }) => {
    const error = new Error("not configured")
    expect(() =>
      HttpExecutor.prepareRedirectUrlOptions("https://cdn.example.net/app.exe", options(), () => {
        throw error
      })
    ).toThrow(error)
  })
})

describe("safeStringifyJson field redaction", () => {
  test("strips token variants", () => {
    const data = { token: "x", TOKEN: "x", access_token: "x", ACCESS_TOKEN: "x", refreshToken: "x" }
    const parsed = JSON.parse(safeStringifyJson(data))
    for (const key of Object.keys(data)) {
      expect(parsed[key]).toBe(hashSensitiveValue("x"))
    }
  })

  test("strips password variants", () => {
    const data = { password: "x", PASSWORD: "x", db_password: "x", userPassword: "x" }
    const parsed = JSON.parse(safeStringifyJson(data))
    for (const key of Object.keys(data)) {
      expect(parsed[key]).toBe(hashSensitiveValue("x"))
    }
  })

  test("strips secret variants", () => {
    const data = { secret: "x", SECRET: "x", clientSecret: "x", SECRET_KEY: "x" }
    const parsed = JSON.parse(safeStringifyJson(data))
    for (const key of Object.keys(data)) {
      expect(parsed[key]).toBe(hashSensitiveValue("x"))
    }
  })

  test("strips key-suffix variants", () => {
    const data = { apiKey: "x", secretKey: "x", accessKey: "x", privateKey: "x", publicKey: "x", ACCESS_KEY: "x", private_key: "x" }
    const parsed = JSON.parse(safeStringifyJson(data))
    for (const key of Object.keys(data)) {
      expect(parsed[key]).toBe(hashSensitiveValue("x"))
    }
  })

  test("strips credential variants", () => {
    const data = { credential: "x", credentials: "x", CREDENTIAL: "x" }
    const parsed = JSON.parse(safeStringifyJson(data))
    for (const key of Object.keys(data)) {
      expect(parsed[key]).toBe(hashSensitiveValue("x"))
    }
  })

  test("strips authorization variants", () => {
    const data = { authorization: "x", Authorization: "x", AUTHORIZATION: "x" }
    const parsed = JSON.parse(safeStringifyJson(data))
    for (const key of Object.keys(data)) {
      expect(parsed[key]).toBe(hashSensitiveValue("x"))
    }
  })

  test("strips auth variants", () => {
    const data = { auth: "x", authToken: "x", AUTH: "x", oauth: "x", authCode: "x" }
    const parsed = JSON.parse(safeStringifyJson(data))
    for (const key of Object.keys(data)) {
      expect(parsed[key]).toBe(hashSensitiveValue("x"))
    }
  })

  test("does not strip non-sensitive fields", () => {
    const data = { name: "myapp", url: "https://example.com", provider: "github", version: "1.0.0", channel: "latest" }
    const parsed = JSON.parse(safeStringifyJson(data))
    expect(parsed).toEqual(data)
  })

  test("skippedNames still overrides non-sensitive fields", () => {
    const data = { name: "myapp", url: "https://example.com" }
    const parsed = JSON.parse(safeStringifyJson(data, new Set(["name"])))
    expect(parsed.name).toBe(hashSensitiveValue("myapp"))
    expect(parsed.url).toBe("https://example.com")
  })

  // a fingerprint is costly to compute, and the data can come from a server (an error response body or its headers)
  test("computes at most 16 fingerprints per call and logs the other sensitive values as <redacted>", () => {
    const data = Array.from({ length: 1000 }, (_, i) => ({ key: `v${i}`, secretKey: { nested: true }, name: `n${i}` }))
    const parsed = JSON.parse(safeStringifyJson(data))

    expect(parsed.slice(0, 16).map((it: any) => it.key)).toEqual(data.slice(0, 16).map(it => hashSensitiveValue(it.key)))
    expect(parsed.slice(16).every((it: any) => it.key === REDACTED_VALUE)).toBe(true)
    expect(parsed.every((it: any, i: number) => it.secretKey === "<stripped sensitive data>" && it.name === `n${i}`)).toBe(true)

    // the limit is per call
    expect(JSON.parse(safeStringifyJson({ token: "x" })).token).toBe(hashSensitiveValue("x"))
  })

  // the publish manager and the update info builder use the result as the key of a publish configuration
  test("fingerprints every sensitive value when called with no limit, so data differing in any of them stringify differently", () => {
    const config = (last: string) => ({ ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`token${i}`, "same"])), lastToken: last })

    expect(safeStringifyJson(config("a"))).toBe(safeStringifyJson(config("b")))
    const unlimited = safeStringifyJson(config("a"), undefined, Number.POSITIVE_INFINITY)
    expect(unlimited).not.toBe(safeStringifyJson(config("b"), undefined, Number.POSITIVE_INFINITY))
    expect(JSON.parse(unlimited).lastToken).toBe(hashSensitiveValue("a"))
    expect(unlimited).not.toContain(REDACTED_VALUE)
  })
})

describe("addSensitiveFieldPattern", () => {
  test("addSensitiveFieldPattern causes matching fields to be redacted by safeStringifyJson", () => {
    addSensitiveFieldPattern("zzTestCustomCred")

    const data = { zzTestCustomCredToken: "secret", name: "safe" }
    const parsed = JSON.parse(safeStringifyJson(data))

    expect(parsed.zzTestCustomCredToken).toBe(hashSensitiveValue("secret"))
    expect(parsed.name).toBe("safe")
  })
})

describe("isSensitiveFieldName", () => {
  test("returns true for sensitive field names", () => {
    expect(isSensitiveFieldName("token")).toBe(true)
    expect(isSensitiveFieldName("AUTH")).toBe(true)
    expect(isSensitiveFieldName("auth_token")).toBe(true)
    expect(isSensitiveFieldName("apiKey")).toBe(true)
    expect(isSensitiveFieldName("SECRET_KEY")).toBe(true)
    expect(isSensitiveFieldName("GH_TOKEN")).toBe(true)
    expect(isSensitiveFieldName("AWS_SECRET_ACCESS_KEY")).toBe(true)
  })

  test("returns false for non-sensitive field names", () => {
    expect(isSensitiveFieldName("name")).toBe(false)
    expect(isSensitiveFieldName("url")).toBe(false)
    expect(isSensitiveFieldName("version")).toBe(false)
    expect(isSensitiveFieldName("channel")).toBe(false)
    expect(isSensitiveFieldName("provider")).toBe(false)
  })
})

describe("detectSha512Encoding", () => {
  const payload = Buffer.from("update-payload")
  const hexSha512 = createHash("sha512").update(payload).digest("hex")
  const base64Sha512 = createHash("sha512").update(payload).digest("base64")

  const devNull = () =>
    new Writable({
      write(_chunk, _encoding, callback) {
        callback()
      },
    })

  test("128-hex-character value is detected as legacy hex", () => {
    expect(hexSha512).toHaveLength(128)
    expect(detectSha512Encoding(hexSha512)).toBe("hex")
  })

  test("base64-encoded value is detected as base64", () => {
    expect(base64Sha512).toHaveLength(88)
    expect(detectSha512Encoding(base64Sha512)).toBe("base64")
  })

  test("DigestTransform validates a legacy hex-encoded expected sha512", async () => {
    const transform = new DigestTransform(hexSha512, "sha512", detectSha512Encoding(hexSha512))
    await pipeline(Readable.from([payload]), transform, devNull())
    expect(transform.actual).toBe(hexSha512)
  })

  test("DigestTransform validates a base64-encoded expected sha512", async () => {
    const transform = new DigestTransform(base64Sha512, "sha512", detectSha512Encoding(base64Sha512))
    await pipeline(Readable.from([payload]), transform, devNull())
    expect(transform.actual).toBe(base64Sha512)
  })

  test("a wrong expected value fails closed with ERR_CHECKSUM_MISMATCH", async () => {
    const wrong = createHash("sha512").update("other-payload").digest("base64")
    const transform = new DigestTransform(wrong, "sha512", detectSha512Encoding(wrong))
    await expect(pipeline(Readable.from([payload]), transform, devNull())).rejects.toThrow(/checksum mismatch/)
  })
})

describe("HttpExecutor redirect limit", () => {
  // A minimal executor whose fake request always responds with a 302 back to the same URL — an infinite
  // redirect loop. Before the redirect-counter fix the counter was never advanced (doApiRequest/doDownload
  // recursed with an unchanged / post-incremented value), so this looped forever; it must now terminate
  // with the max-redirect error after `maxRedirects` hops.
  class LoopingExecutor extends HttpExecutor<any> {
    requestCount = 0

    createRequest(_options: RequestOptions, callback: (response: any) => void): any {
      this.requestCount++
      const response = {
        statusCode: 302,
        statusMessage: "Found",
        headers: { location: "https://example.com/loop" },
        on() {},
        resume() {},
        setEncoding() {},
      }
      // synchronous is fine at depth ~maxRedirects; exercises the recursion path directly
      callback(response)
      return { on() {}, end() {}, abort() {} }
    }

    // expose the protected doDownload for testing
    runDownload(callback: (error: Error | null) => void): void {
      this.doDownload(
        { protocol: "https:", hostname: "example.com", path: "/start" },
        { responseHandler: null, onCancel: () => {}, callback, options: {} as any, destination: null },
        0
      )
    }
  }

  test("doDownload terminates with a max-redirect error instead of looping forever", () => {
    const executor = new LoopingExecutor()
    let error: Error | null = null
    executor.runDownload(e => {
      error = e
    })
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toMatch(/Too many redirects/)
    // guard is `redirectCount < maxRedirects`: maxRedirects recursions + the initial request
    expect(executor.requestCount).toBe(executor["maxRedirects"] + 1)
  })

  test("doApiRequest rejects with a max-redirect error instead of looping forever", async () => {
    const executor = new LoopingExecutor()
    await expect(executor.doApiRequest({ protocol: "https:", hostname: "example.com", path: "/start" }, new CancellationToken(), request => request.end())).rejects.toThrow(
      /Too many redirects/
    )
    // Same limit as doDownload: maxRedirects recursions + the initial request
    expect(executor.requestCount).toBe(executor["maxRedirects"] + 1)
  })
})

// A real request through Node's http module, by default through its keep-alive global agent
class NodeExecutor extends HttpExecutor<http.ClientRequest> {
  createRequest(options: RequestOptions, callback: (response: http.IncomingMessage) => void): http.ClientRequest {
    return http.request(options, callback)
  }

  runDownload(url: URL, timeout: number, callback: (error: Error | null) => void, agent?: http.Agent, headers?: OutgoingHttpHeaders): void {
    this.doDownload(
      { protocol: url.protocol, hostname: url.hostname, port: url.port, path: url.pathname, timeout, agent, headers },
      {
        responseHandler: (response, done) => {
          response.resume()
          response.on("end", () => done(null))
        },
        onCancel: () => {},
        callback,
        options: { cancellationToken: new CancellationToken() },
        destination: null,
      },
      0
    )
  }
}

describe("HttpExecutor download Location handling", () => {
  // Answers every request synchronously with `statusCode` and a Location to `location`; like http.request, createRequest throws for a
  // protocol other than http(s). Without the guard, that throw escaped from the response listener (an uncaught exception).
  class LocationExecutor extends HttpExecutor<any> {
    requestCount = 0

    constructor(
      private readonly statusCode: number,
      private readonly location: string,
      // when set, what createRequest throws for the request of a redirect
      private readonly thrownOnRedirect: unknown = null
    ) {
      super()
    }

    createRequest(options: RequestOptions, callback: (response: any) => void): any {
      if (options.protocol !== "http:" && options.protocol !== "https:") {
        throw new TypeError(`Protocol "${options.protocol}" not supported. Expected "http:"`)
      }
      if (this.requestCount > 0 && this.thrownOnRedirect != null) {
        // oxlint-disable-next-line typescript/only-throw-error -- the test needs a non-Error throw
        throw this.thrownOnRedirect
      }
      this.requestCount++
      callback({ statusCode: this.statusCode, statusMessage: "", headers: { location: this.location }, on() {}, resume() {}, setEncoding() {} })
      return { on() {}, end() {}, abort() {} }
    }

    runDownload(callback: (error: Error | null) => void): void {
      this.doDownload(
        { protocol: "https:", hostname: "example.com", path: "/start" },
        { responseHandler: (_response, done) => done(null), onCancel: () => {}, callback, options: {} as any, destination: null },
        0
      )
    }
  }

  for (const [label, location, message] of [
    ["to a protocol other than http(s)", "ftp://example.com/x", 'Cannot follow the redirect to the "ftp:" protocol'],
    ["that is not a valid URL", "http://exa mple.com/x", "Invalid URL"],
  ] as const) {
    test(`doDownload fails, rather than throws, on a redirect ${label}`, () => {
      const executor = new LocationExecutor(302, location)
      const errors: Array<Error | null> = []
      expect(() => executor.runDownload(e => errors.push(e))).not.toThrow()
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(Error)
      expect(errors[0]!.message).toContain(message)
      expect(executor.requestCount).toBe(1)
    })
  }

  test("doDownload fails with an Error when following a redirect throws something else", () => {
    const executor = new LocationExecutor(302, "https://example.com/next", "not an Error")
    const errors: Array<Error | null> = []
    expect(() => executor.runDownload(e => errors.push(e))).not.toThrow()
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(Error)
    expect(errors[0]?.message).toBe("Cannot follow the redirect: not an Error")
    expect(executor.requestCount).toBe(1)
  })

  // A real request through Node's keep-alive agent: a redirect's body that is not read keeps its socket busy, and the socket's timeout
  // then calls back a second time, after the download has settled
  for (const [label, location, error] of [
    ["is followed", "/target", null],
    ["cannot be followed", "ftp://example.com/x", 'Cannot follow the redirect to the "ftp:" protocol'],
  ] as const) {
    test(`doDownload calls back once when a redirect ${label}`, async () => {
      const TIMEOUT = 200
      const server = http.createServer((request, response) => {
        if (request.url === "/start") {
          response.writeHead(302, { Location: location, "Content-Length": 5 })
          response.end("moved")
        } else {
          response.end("body")
        }
      })
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      try {
        const address = server.address()
        if (address == null || typeof address === "string") {
          throw new Error("server has no port")
        }
        const results: Array<string | null> = []
        await new Promise<void>(resolve => {
          new NodeExecutor().runDownload(new URL(`http://127.0.0.1:${address.port}/start`), TIMEOUT, e => {
            results.push(e == null ? null : e.message)
            resolve()
          })
        })
        // nothing to wait for but the request's timeout passing without a second call
        await new Promise(resolve => setTimeout(resolve, TIMEOUT * 4))
        expect(results).toEqual([error])
      } finally {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    })
  }

  // the redirect's drained socket goes back to the agent, which sets its own idle timeout on it while the target is still streaming
  test("doDownload is not failed by the agent's idle timeout on the redirect's socket", async () => {
    const AGENT_TIMEOUT = 100
    const server = http.createServer((request, response) => {
      if (request.url === "/start") {
        response.writeHead(302, { Location: "/target", "Content-Length": 5 })
        response.end("moved")
      } else {
        response.writeHead(200, { "Content-Length": 8 })
        response.write("body")
        setTimeout(() => response.end("done"), AGENT_TIMEOUT * 4)
      }
    })
    const agent = new http.Agent({ keepAlive: true, timeout: AGENT_TIMEOUT })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (address == null || typeof address === "string") {
        throw new Error("server has no port")
      }
      const results: Array<string | null> = []
      await new Promise<void>(resolve => {
        new NodeExecutor().runDownload(
          new URL(`http://127.0.0.1:${address.port}/start`),
          5000,
          e => {
            results.push(e == null ? null : e.message)
            resolve()
          },
          agent
        )
      })
      await new Promise(resolve => setTimeout(resolve, AGENT_TIMEOUT * 2))
      expect(results).toEqual([null])
    } finally {
      agent.destroy()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  test("doDownload ignores a Location on a response that is not a redirect", () => {
    const executor = new LocationExecutor(200, "ftp://example.com/x")
    const errors: Array<Error | null> = []
    executor.runDownload(e => errors.push(e))
    expect(errors).toEqual([null])
    expect(executor.requestCount).toBe(1)
  })
})

// Electron's net connects to a Host header's value instead of the URL's host: on another origin it is removed, whatever the policy keeps
// header names come from servers, apps and providers: __proto__, constructor or prototype must never reach an object's prototype
describe("HttpExecutor.crossOriginHeaders and header names that are object keys", () => {
  const hop = { from: new URL("https://feed.example.com/updates/"), to: new URL("https://cdn.example.net/app.exe") }
  const hostile = () => JSON.parse('{"__proto__": {"polluted": "yes"}, "constructor": "c", "prototype": "p", "X-Tenant": "acme"}') as http.OutgoingHttpHeaders

  test("never pollute a prototype, from the headers, the policy's result or the request's own headers", () => {
    const result = HttpExecutor.crossOriginHeaders(hostile(), hostile(), hop, given => ({ ...given, ...hostile() }))
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect((result as Record<string, unknown>).polluted).toBeUndefined()
    // dropped like the unsafe keys deepAssign never assigns; the other headers are kept
    expect(Object.keys(result)).toEqual(["X-Tenant"])
  })

  test("the default policy drops them too", () => {
    const options = HttpExecutor.prepareRedirectUrlOptions("https://cdn.example.net/app.exe", {
      protocol: "https:",
      hostname: "feed.example.com",
      path: "/app.exe",
      headers: hostile(),
    })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(options.headers)).toBe(Object.prototype)
    // X-Tenant is not one of the headers it sends to another origin: only the default User-Agent and Cache-Control are left
    expect(Object.keys(options.headers ?? {})).toEqual(["User-Agent", "Cache-Control"])
  })
})

describe("HttpExecutor.crossOriginHeaders and a Host header", () => {
  const hop = { from: new URL("https://feed.example.com/updates/"), to: new URL("https://cdn.example.net/app.exe") }

  test("is not offered to the policy, nor sent when the policy adds one", () => {
    const offered: Array<Array<string>> = []
    const headers = HttpExecutor.crossOriginHeaders({ Host: "feed.internal.example", "X-Tenant": "acme" }, null, hop, given => {
      offered.push(Object.keys(given))
      return { ...given, HOST: "other.example.org" }
    })
    expect(offered).toEqual([["X-Tenant"]])
    expect(headers).toEqual({ "X-Tenant": "acme" })
  })

  test("is kept on the same origin", () => {
    const headers = { Host: "feed.internal.example" }
    expect(HttpExecutor.crossOriginHeaders(headers, null, { from: hop.from, to: new URL("https://feed.example.com/app.exe") }, () => ({}))).toBe(headers)
  })
})

// the port `server` listens on, on 127.0.0.1: two servers on different ports are two origins
async function listen(server: http.Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address == null || typeof address === "string") {
    throw new Error("server has no port")
  }
  return address.port
}

describe("HttpExecutor request auth option on a redirect", () => {
  // Node's `auth` option is sent as a Basic Authorization header. Two servers on different ports are two origins.
  async function authorizationAtTarget(crossOrigin: boolean): Promise<string | undefined> {
    let received: string | undefined = "<not requested>"
    const target = http.createServer((request, response) => {
      received = request.headers.authorization
      response.end("ok")
    })
    const targetPort = await listen(target)
    const origin = http.createServer((request, response) => {
      if (request.url === "/start") {
        response.writeHead(302, { Location: crossOrigin ? `http://127.0.0.1:${targetPort}/target` : "/target" })
        response.end()
      } else {
        received = request.headers.authorization
        response.end("ok")
      }
    })
    const originPort = await listen(origin)
    try {
      await new NodeExecutor().request({ protocol: "http:", hostname: "127.0.0.1", port: originPort, path: "/start", auth: "user:secret" })
      return received
    } finally {
      for (const server of [origin, target]) {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    }
  }

  test("is kept on a same-origin redirect", async () => {
    expect(await authorizationAtTarget(false)).toBe(`Basic ${Buffer.from("user:secret").toString("base64")}`)
  })

  test("is dropped on a cross-origin redirect", async () => {
    expect(await authorizationAtTarget(true)).toBeUndefined()
  })

  test.for([
    ["another host", false, "https://cdn.example.net/app.exe"],
    ["another port", false, "https://feed.example.com:8443/app.exe"],
    ["another scheme", false, "http://feed.example.com/app.exe"],
    ["the same origin", true, "/other/app.exe"],
  ] as const)("a redirect to %s keeps the auth option: %s", ([, isKept, location]) => {
    const options = HttpExecutor.prepareRedirectUrlOptions(location, { protocol: "https:", hostname: "feed.example.com", path: "/updates/app.exe", auth: "user:secret" })
    expect(options.auth).toBe(isKept ? "user:secret" : undefined)
  })

  // the debug line is the feature: DEBUG=electron-builder shows the dropped option with both origins, never the credentials
  test("a dropped auth option is logged at debug level with both origins, without the credentials", () => {
    // the debug module builder-util-runtime itself loads
    const runtimeDebug = createRequire(path.join(__dirname, "..", "..", "packages", "builder-util-runtime", "package.json"))("debug") as DebugModule
    const lines: Array<string> = []
    const previousLog = runtimeDebug.log
    const previousNamespaces = runtimeDebug.disable()
    runtimeDebug.log = (...args: Array<unknown>) => lines.push(args.map(String).join(" "))
    runtimeDebug.enable("electron-builder")
    try {
      HttpExecutor.prepareRedirectUrlOptions("https://cdn.example.net/app.exe", { protocol: "https:", hostname: "feed.example.com", path: "/app.exe", auth: "user:secret" })
      HttpExecutor.prepareRedirectUrlOptions("https://cdn.example.net/app.exe", { protocol: "https:", hostname: "feed.example.com", path: "/app.exe" })
    } finally {
      runtimeDebug.log = previousLog
      runtimeDebug.enable(previousNamespaces)
    }
    const authLines = lines.filter(it => it.includes("auth option"))
    expect(authLines).toHaveLength(1)
    expect(authLines[0]).toContain("https://feed.example.com → https://cdn.example.net")
    expect(lines.join("\n")).not.toContain("secret")
  })
})

// An HttpExecutor follows a 302 to another origin (two servers on different ports) with a credential in a custom header that no list of
// credential header names has, X-Api-Token, through a request and a download
describe("the cross-origin header policy on a redirect", () => {
  async function withServers(crossOrigin: boolean, run: (startUrl: URL) => Promise<unknown>): Promise<{ result: unknown; atTarget: http.IncomingHttpHeaders | null }> {
    let atTarget: http.IncomingHttpHeaders | null = null
    const target = http.createServer((request, response) => {
      atTarget = request.headers
      response.end("ok")
    })
    const targetPort = await listen(target)
    const origin = http.createServer((request, response) => {
      if (request.url === "/start") {
        response.writeHead(302, { Location: crossOrigin ? `http://127.0.0.1:${targetPort}/target` : "/target" })
        response.end()
      } else {
        atTarget = request.headers
        response.end("ok")
      }
    })
    const originPort = await listen(origin)
    try {
      const result = await run(new URL(`http://127.0.0.1:${originPort}/start`))
      return { result, atTarget }
    } finally {
      for (const server of [origin, target]) {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    }
  }

  const headers = (): OutgoingHttpHeaders => ({ "X-Api-Token": "secret", Authorization: "token secret", Accept: "application/json" })

  const request = (executor: NodeExecutor) => (startUrl: URL) =>
    executor.request({ protocol: "http:", hostname: startUrl.hostname, port: startUrl.port, path: startUrl.pathname, headers: headers() }).then(
      () => null,
      (e: unknown) => e
    )

  const download = (executor: NodeExecutor) => (startUrl: URL) => new Promise<Error | null>(resolve => executor.runDownload(startUrl, 5000, resolve, undefined, headers()))

  for (const [label, run] of [
    ["a request", request],
    ["a download", download],
  ] as const) {
    test(`${label} reaches another origin without the custom and credential headers, by default`, async () => {
      const { result, atTarget } = await withServers(true, run(new NodeExecutor()))
      expect(result).toBeNull()
      expect(atTarget?.["x-api-token"]).toBeUndefined()
      expect(atTarget?.authorization).toBeUndefined()
      // the headers that carry no credential go on
      expect(atTarget?.accept).toBe("application/json")
    })

    test(`${label} keeps them on the same origin`, async () => {
      const { result, atTarget } = await withServers(false, run(new NodeExecutor()))
      expect(result).toBeNull()
      expect(atTarget?.["x-api-token"]).toBe("secret")
      expect(atTarget?.authorization).toBe("token secret")
    })

    test(`${label} gives the default policy's onDropped the custom header it leaves out, with both origins`, async () => {
      const onDropped = vi.fn()
      const { result } = await withServers(true, run(new NodeExecutor(createDefaultCrossOriginHeaderPolicy(onDropped))))
      expect(result).toBeNull()
      expect(onDropped).toHaveBeenCalledOnce()
      const [names, hop] = onDropped.mock.calls[0]
      // Authorization is a well-known credential header: left out without being reported
      expect(names).toEqual(["x-api-token"])
      expect(hop.from.origin).not.toBe(hop.to.origin)
    })

    test(`${label} sends another origin a header that a constructor-passed policy keeps`, async () => {
      const keepApiToken: CrossOriginHeaderPolicy = given => filterHeaders(given, name => ["x-api-token", "accept"].includes(name.toLowerCase()))
      const { result, atTarget } = await withServers(true, run(new NodeExecutor(keepApiToken)))
      expect(result).toBeNull()
      expect(atTarget?.["x-api-token"]).toBe("secret")
      expect(atTarget?.authorization).toBeUndefined()
    })
  }
})

describe("createDefaultCrossOriginHeaderPolicy", () => {
  const hop = { from: new URL("https://api.example.com/upload"), to: new URL("https://storage.example.net/bucket/file") }
  const headersWithoutCredential = (): OutgoingHttpHeaders => ({
    Accept: "application/json",
    "Accept-Encoding": "gzip",
    "Accept-Language": "en",
    "Cache-Control": "no-cache",
    "Content-Encoding": "gzip",
    "Content-Language": "en",
    "Content-Length": 3,
    "Content-Type": "application/octet-stream",
    "If-Match": '"a"',
    "If-Modified-Since": "Mon, 23 Nov 2026 00:00:00 GMT",
    "If-None-Match": '"b"',
    "If-Range": '"c"',
    "If-Unmodified-Since": "Mon, 23 Nov 2026 00:00:00 GMT",
    Pragma: "no-cache",
    RANGE: "bytes=0-9",
    "user-agent": "electron-builder",
  })

  test("sends the headers that carry no credential, whatever their case, and no other one", ({ expect }) => {
    const policy = createDefaultCrossOriginHeaderPolicy()
    expect(policy({ ...headersWithoutCredential(), "X-Api-Token": "secret", Authorization: "token t", Cookie: "c=1", "X-Tenant": "acme" }, hop)).toEqual(headersWithoutCredential())
  })

  test("gives onDropped the lowercase names of the headers it leaves out other than the well-known credential headers, once each and never their values", ({ expect }) => {
    const onDropped = vi.fn()
    const policy = createDefaultCrossOriginHeaderPolicy(onDropped)
    policy({ ...headersWithoutCredential(), "X-Api-Token": "secret", "x-api-token": "secret", "X-Tenant": "acme", Authorization: "token t", "X-Unset": undefined }, hop)
    expect(onDropped).toHaveBeenCalledExactlyOnceWith(["x-api-token", "x-tenant"], hop)
  })

  test("does not call onDropped when it leaves out none, or only the well-known credential headers", ({ expect }) => {
    const onDropped = vi.fn()
    const policy = createDefaultCrossOriginHeaderPolicy(onDropped)
    policy(headersWithoutCredential(), hop)
    // the well-known credential header names, whatever their case and separators
    const wellKnownCredentials = {
      Authorization: "token t",
      "Proxy-Authorization": "Basic p",
      Cookie: "c=1",
      PRIVATE_TOKEN: "glpat",
      "x-api-key": "k",
      "X-Auth-Token": "t",
      XAccessToken: "a",
      "X-GitLab-Token": "g",
      "x-csrf-token": "c",
    }
    expect(policy({ ...headersWithoutCredential(), ...wellKnownCredentials }, hop)).toEqual(headersWithoutCredential())
    expect(onDropped).not.toHaveBeenCalled()
  })
})

// a query or fragment can carry a credential (a pre-signed URL's signature, a feed token): logs and error messages name a URL without them
describe("urlWithoutQuery", () => {
  test.each([
    ["https://cdn.example.net/app.exe?X-Amz-Signature=secret#frag", "https://cdn.example.net/app.exe"],
    ["https://user:secret@feed.example.com:8443/updates/latest.yml?token=secret", "https://feed.example.com:8443/updates/latest.yml"],
    ["app-1.1.0.exe?sig=secret", "app-1.1.0.exe"],
    ["/updates/app.exe?token=secret", "/updates/app.exe"],
    ["app Setup 1.0.0.exe#token=secret", "app Setup 1.0.0.exe"],
    ["app.exe", "app.exe"],
  ])("%s is named %s", (url, expected) => {
    expect(urlWithoutQuery(url)).toBe(expected)
    if (url.includes("://")) {
      expect(urlWithoutQuery(new URL(url))).toBe(expected)
    }
  })

  test("a missing or non-string url is named without throwing", () => {
    expect(urlWithoutQuery(undefined as any)).toBe("(no url)")
    expect(urlWithoutQuery(null as any)).toBe("(no url)")
    expect(urlWithoutQuery(Object.create(null))).toBe("(no url)")
  })

  test("an API request's 404 error names the path without its query", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (address == null || typeof address === "string") {
        throw new Error("server has no port")
      }
      const error = await new NodeExecutor().request({ protocol: "http:", hostname: "127.0.0.1", port: address.port, path: "/latest.yml?token=feed-secret" }).then(
        () => null,
        (e: unknown) => e
      )
      expect(String(error)).toContain(`url: http://127.0.0.1:${address.port}/latest.yml`)
      expect(String(error)).not.toContain("feed-secret")
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})

// the feed-query warnings name the query parameters, never a value: a part without a name, or with nothing but `=` after its first `=`, is only counted
describe("queryParameterNamesForLog", () => {
  // a bare token of 32 bytes in base64, the shape of randomBytes(32).toString("base64"): 43 characters and a single `=` of padding
  const token = createHash("sha256").update("feed token").digest("base64")

  test.each<[string, Array<string>]>([
    ["token=abc&tenant=acme&token=again", ["token", "tenant"]],
    ["BARESECRET", ["1 value without a name"]],
    ["a=1&BARESECRET", ["a", "1 value without a name"]],
    ["ONE-SECRET&b=1&TWO-SECRET", ["b", "2 values without a name"]],
    ["=x", ["1 value without a name"]],
    ["BARESECRET&token=t&=OTHERSECRET&PADDEDSECRET==", ["token", "3 values without a name"]],
    // base64 padding, also as URLSearchParams writes it back (`=%3D`)
    ["dGVzdA==", ["1 value without a name"]],
    ["a=1&dGVzdA==", ["a", "1 value without a name"]],
    ["dGVzdA=%3D", ["1 value without a name"]],
    // a single `=` of padding, and a name with an empty value, which cannot be told apart from it
    ["YWI=", ["1 value without a name"]],
    [token, ["1 value without a name"]],
    [`a=1&${token}&b=2`, ["a", "b", "1 value without a name"]],
    ["token=", ["1 value without a name"]],
    ["a&b=", ["2 values without a name"]],
    // a name is decoded like URLSearchParams does, and an encoded `=` does not give a value a name
    ["to%6Ben=abc&my+key=1&BARE%3DSECRET", ["token", "my key", "1 value without a name"]],
    // the second `?` of a doubled `??` is a name, as URL.searchParams reads it
    ["?=x", ["?"]],
    ["&", []],
    ["", []],
  ])("%j is named %j", (query, expected) => {
    expect(queryParameterNamesForLog(query)).toEqual(expected)
  })
})

describe("HttpExecutor request timeout on a kept-alive socket", () => {
  // the agent keeps a finished request's socket and sets its own idle timeout on it: that timeout must not reach the request's callback
  const AGENT_TIMEOUT = 100

  async function withServer(handler: http.RequestListener, task: (url: URL, agent: http.Agent) => Promise<void>, agentTimeout = AGENT_TIMEOUT): Promise<void> {
    const server = http.createServer(handler)
    const agent = new http.Agent({ keepAlive: true, timeout: agentTimeout })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (address == null || typeof address === "string") {
        throw new Error("server has no port")
      }
      await task(new URL(`http://127.0.0.1:${address.port}/file`), agent)
    } finally {
      agent.destroy()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  }

  function download(url: URL, agent: http.Agent, timeout: number, results: Array<string | null>): Promise<void> {
    return new Promise<void>(resolve => {
      new NodeExecutor().runDownload(
        url,
        timeout,
        e => {
          results.push(e == null ? null : e.message)
          resolve()
        },
        agent
      )
    })
  }

  function freeSocket(agent: http.Agent) {
    const sockets = Object.values(agent.freeSockets).flat()
    expect(sockets).toHaveLength(1)
    const socket = sockets[0]
    if (socket == null) {
      throw new Error("the agent keeps no socket")
    }
    return socket
  }

  test("doDownload calls back once when the agent's idle timeout passes after the download", async () => {
    await withServer(
      (_request, response) => response.end("body"),
      async (url, agent) => {
        const results: Array<string | null> = []
        await download(url, agent, 5000, results)
        await new Promise(resolve => setTimeout(resolve, AGENT_TIMEOUT * 4))
        expect(results).toEqual([null])
      }
    )
  })

  test("doDownload calls back once for an error status, whose body it does not use", async () => {
    const TIMEOUT = 200
    await withServer(
      (_request, response) => {
        response.writeHead(404, { "Content-Length": 9 })
        response.end("not found")
      },
      async (url, agent) => {
        const results: Array<string | null> = []
        await download(url, agent, TIMEOUT, results)
        await new Promise(resolve => setTimeout(resolve, TIMEOUT * 4))
        expect(results).toHaveLength(1)
        expect(results[0]).toContain("status 404")
      }
    )
  })

  test("requests over one kept-alive socket do not add up timeout listeners on it", async () => {
    await withServer(
      (_request, response) => response.end("body"),
      async (url, agent) => {
        const results: Array<string | null> = []
        await download(url, agent, 5000, results)
        // the agent takes the socket back after the request closes
        await new Promise(resolve => setImmediate(resolve))
        const socket = freeSocket(agent)
        const listeners = socket.listenerCount("timeout")
        for (let i = 0; i < 3; i++) {
          await download(url, agent, 5000, results)
          await new Promise(resolve => setImmediate(resolve))
        }
        expect(freeSocket(agent)).toBe(socket)
        expect(socket.listenerCount("timeout")).toBe(listeners)
        expect(results).toEqual([null, null, null, null])
      },
      // an idle timeout long enough to keep the socket between the requests
      5000
    )
  })

  test("a stalled body still times out", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200, { "Content-Length": 100 })
        response.write("start")
      },
      async (url, agent) => {
        const results: Array<string | null> = []
        await download(url, agent, 200, results)
        expect(results[0]).toBe("Request timed out")
      }
    )
  })
})

describe("HttpExecutor error response redaction", () => {
  // Answers the request with `statusCode`, `headers` and `body`. The error message of a response of 400 or more logs its headers and
  // a JSON body with sensitive values replaced by fingerprints.
  class ErrorExecutor extends HttpExecutor<any> {
    constructor(
      private readonly statusCode: number,
      private readonly headers: Record<string, string>,
      private readonly body: string
    ) {
      super()
    }

    createRequest(_options: RequestOptions, callback: (response: any) => void): any {
      const response = Object.assign(new EventEmitter(), { statusCode: this.statusCode, statusMessage: "", headers: this.headers, setEncoding() {} })
      return Object.assign(new EventEmitter(), {
        abort() {},
        end: () => {
          callback(response)
          response.emit("data", this.body)
          response.emit("end")
        },
      })
    }
  }

  const FINGERPRINTS = /[a-f0-9]{32} \(redacted fingerprint\)/g

  function requestError(executor: ErrorExecutor): Promise<any> {
    return executor.request({ protocol: "https:", hostname: "example.com", path: "/latest.yml" }).catch(e => e)
  }

  test("a JSON error body with many sensitive values fails the request without fingerprinting each of them", async () => {
    const body = JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ key: `v${i}` })))
    const error = await requestError(new ErrorExecutor(500, { "content-type": "application/json" }, body))

    expect(error).toBeInstanceOf(HttpError)
    expect(error.statusCode).toBe(500)
    expect(error.message.match(FINGERPRINTS)).toHaveLength(16)
    expect(error.message).toContain(REDACTED_VALUE)
  })

  test("a 404 with many sensitive headers fails the request without fingerprinting each of them", async () => {
    const headers = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`x${i}-key`, `v${i}`]))
    const error = await requestError(new ErrorExecutor(404, headers, ""))

    expect(error).toBeInstanceOf(HttpError)
    expect(error.statusCode).toBe(404)
    expect(error.message.match(FINGERPRINTS)).toHaveLength(16)
    expect(error.message).toContain(REDACTED_VALUE)
  })
})

describe("hashSensitiveValue", () => {
  const FINGERPRINT = /^[a-f0-9]{32} \(redacted fingerprint\)$/

  test("maps the same value to the same fingerprint within a run, and different values to different ones", ({ expect }) => {
    const first = hashSensitiveValue("hunter2")
    expect(first).toMatch(FINGERPRINT)
    expect(hashSensitiveValue("hunter2")).toBe(first)
    expect(hashSensitiveValue("hunter3")).not.toBe(first)
    expect(hashSensitiveValue("")).toMatch(FINGERPRINT)
  })

  // a plain (unkeyed) hash of a weak secret in a log could be checked against guesses offline
  test("is not a plain hash of the value, and does not contain it", ({ expect }) => {
    const output = hashSensitiveValue("hunter2")
    const fingerprint = output.split(" ")[0]
    for (const algorithm of ["sha256", "sha1", "md5"]) {
      const digest = createHash(algorithm).update("hunter2").digest("hex")
      expect(output).not.toContain(digest)
      expect(digest.startsWith(fingerprint)).toBe(false)
    }
    expect(output).not.toContain("hunter2")
  })

  test("never throws: a value that cannot be read is logged as a constant", ({ expect }) => {
    const unreadable = {
      toString() {
        throw new Error("boom")
      },
    }
    expect(hashSensitiveValue(unreadable as unknown as string)).toBe(REDACTED_VALUE)
  })
})
