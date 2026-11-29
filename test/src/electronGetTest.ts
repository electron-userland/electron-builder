import { exec, InvalidConfigurationError } from "builder-util";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import * as fs from "fs/promises";
import * as http from "http";
import { createRequire } from "module";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as tar from "tar";
import { TmpDir } from "temp-file";
import { inspect } from "util";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import {
  ArtifactDownloadOptions,
  CacheState,
  ElectronGetOptions,
  downloadBuilderToolset,
  downloadElectronArtifact,
  getBinariesMirrorUrl,
  reinitializeProxy,
} from "app-builder-lib/internal";
import { HttpError } from "builder-util-runtime";
import { importCertificate } from "app-builder-lib/src/codeSign/codesign.js";
import {
  buildElectronArtifactConfig,
  defaultElectronGetCacheRoot,
  download,
  getCacheDirectoryInternal,
  parseChecksumFile,
  resolveSeededChecksums,
  retryDownload,
  shouldRetryDownloadError,
} from "app-builder-lib/src/util/electronGet.js";
import { ELECTRON_VERSION } from "./helpers/testConfig";

// ─── Test helpers ─────────────────────────────────────────────────────────────

/**
 * Creates a minimal tar.gz with a nested directory so tar.extract({ strip: 1 }) works.
 * Entry layout: inner/<name> — strip:1 extracts <name> directly into the target dir.
 */
async function createMinimalTarGz(
  archivePath: string,
  files: Record<string, string>,
): Promise<void> {
  const tmpDir = new TmpDir("eb-test-tar");
  try {
    const dir = await tmpDir.createTempDir();
    const innerDir = path.join(dir, "inner");
    await fs.mkdir(innerDir);
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(innerDir, name), content);
    }
    await tar.create({ gzip: true, file: archivePath, cwd: dir }, ["inner"]);
  } finally {
    await tmpDir.cleanup();
  }
}

/** Starts a local HTTP server that serves the given archive file for any request. */
async function startArtifactServer(archivePath: string): Promise<{
  port: number;
  requestedPaths: string[];
  close: () => Promise<void>;
}> {
  const requestedPaths: string[] = [];
  const server = http.createServer((req, res) => {
    requestedPaths.push(req.url ?? "");
    const data = readFileSync(archivePath);
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(data.length),
    });
    res.end(data);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    requestedPaths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ─── getCacheDirectory ────────────────────────────────────────────────────────

describe("getCacheDirectory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("returns ELECTRON_BUILDER_CACHE when set", async ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_CACHE", "/custom/cache");
    expect(await getCacheDirectoryInternal({ allowEnvVarOverride: true })).toBe(
      path.resolve("/custom/cache"),
    );
  });

  test("trims whitespace from ELECTRON_BUILDER_CACHE", async ({ expect }) => {
    vi.stubEnv("ELECTRON_BUILDER_CACHE", "  /padded/path  ");
    expect(await getCacheDirectoryInternal({ allowEnvVarOverride: true })).toBe(
      path.resolve("/padded/path"),
    );
  });

  test("returns platform-appropriate default when env var is absent", async ({
    expect,
  }) => {
    vi.stubEnv("ELECTRON_BUILDER_CACHE", "");
    const result = await getCacheDirectoryInternal({
      allowEnvVarOverride: true,
    });
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
    if (process.platform === "darwin") {
      expect(result).toContain("Library/Caches/electron-builder");
    } else if (process.platform === "win32") {
      expect(result.toLowerCase()).toContain("electron-builder");
    } else {
      expect(result).toContain("electron-builder");
    }
  });

  test("respects XDG_CACHE_HOME on linux", async ({ expect, skip }) => {
    if (process.platform !== "linux") {
      skip(); // test is Linux-specific, skip on other platforms
      return;
    }
    vi.stubEnv("ELECTRON_BUILDER_CACHE", "");
    vi.stubEnv("XDG_CACHE_HOME", "/xdg/cache");
    expect(await getCacheDirectoryInternal({ allowEnvVarOverride: true })).toBe(
      "/xdg/cache/electron-builder",
    );
  });

  test("falls back to tmpdir when LOCALAPPDATA is absent on Windows", async ({
    expect,
    skip,
  }) => {
    if (process.platform !== "win32") {
      skip(); // test is Windows-specific, skip on other platforms
      return;
    }
    vi.stubEnv("LOCALAPPDATA", "");
    const result = await getCacheDirectoryInternal({
      isAvoidSystemOnWindows: true,
      allowEnvVarOverride: false,
    });
    expect(result).toContain(os.tmpdir());
  });

  test("allowEnvVarOverride:false ignores ELECTRON_BUILDER_CACHE even when set", async ({
    expect,
  }) => {
    vi.stubEnv("ELECTRON_BUILDER_CACHE", "/custom/cache");
    const result = await getCacheDirectoryInternal({
      allowEnvVarOverride: false,
    });
    expect(result).not.toBe("/custom/cache");
    expect(result).toContain("electron-builder");
  });

  test("ignores ELECTRON_BUILDER_CACHE when value has no filesystem root (relative path)", async ({
    expect,
  }) => {
    vi.stubEnv("ELECTRON_BUILDER_CACHE", "relative/path/no-root");
    const result = await getCacheDirectoryInternal({
      allowEnvVarOverride: true,
    });
    expect(result).not.toBe("relative/path/no-root");
    expect(result).toContain("electron-builder");
  });

  test("falls back to tmpdir when USERNAME is 'system' (isAvoidSystemOnWindows defaults to true)", async ({
    expect,
    skip,
  }) => {
    if (process.platform !== "win32") {
      skip(); // test is Windows-specific, skip on other platforms
      return;
    }
    vi.stubEnv("LOCALAPPDATA", "C:\\Users\\system\\AppData\\Local");
    vi.stubEnv("USERNAME", "system");
    const result = await getCacheDirectoryInternal({
      allowEnvVarOverride: false,
    });
    expect(result).toContain(os.tmpdir());
  });

  test("falls back to tmpdir when LOCALAPPDATA path contains \\windows\\system32\\", async ({
    expect,
    skip,
  }) => {
    if (process.platform !== "win32") {
      skip(); // test is Windows-specific, skip on other platforms
      return;
    }
    vi.stubEnv(
      "LOCALAPPDATA",
      "C:\\Windows\\System32\\config\\systemprofile\\AppData\\Local",
    );
    vi.stubEnv("USERNAME", "not-system");
    const result = await getCacheDirectoryInternal({
      allowEnvVarOverride: false,
    });
    expect(result).toContain(os.tmpdir());
  });

  test("isAvoidSystemOnWindows:false does not fall back to tmpdir for USERNAME=system", async ({
    expect,
    skip,
  }) => {
    if (process.platform !== "win32") {
      skip(); // test is Windows-specific, skip on other platforms
      return;
    }
    vi.stubEnv("LOCALAPPDATA", "C:\\Users\\system\\AppData\\Local");
    vi.stubEnv("USERNAME", "system");
    const result = await getCacheDirectoryInternal({
      isAvoidSystemOnWindows: false,
      allowEnvVarOverride: false,
    });
    expect(result).not.toContain(os.tmpdir());
    expect(result).toContain("electron-builder");
  });
});

describe("getBinariesMirrorUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Belt-and-suspenders: vi.unstubAllEnvs() may silently no-op on Windows when the OS
  // normalises env var names to a different case than the key stored in Vitest's registry.
  // Explicit delete guarantees nothing leaks into the functional download tests below.
  afterAll(() => {
    for (const key of [
      "NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR",
      "npm_config_electron_builder_binaries_mirror",
      "npm_package_config_electron_builder_binaries_mirror",
      "ELECTRON_BUILDER_BINARIES_MIRROR",
    ]) {
      delete process.env[key];
    }
  });

  test("returns GitHub default when no env var is set", ({ expect }) => {
    expect(getBinariesMirrorUrl("my-org/my-repo")).toBe(
      "https://github.com/my-org/my-repo/releases/download/",
    );
  });

  test("uses the provided githubOrgRepo in the default URL", ({ expect }) => {
    expect(
      getBinariesMirrorUrl("electron-userland/electron-builder-binaries"),
    ).toBe(
      "https://github.com/electron-userland/electron-builder-binaries/releases/download/",
    );
  });

  test("ELECTRON_BUILDER_BINARIES_MIRROR overrides the GitHub default", ({
    expect,
  }) => {
    vi.stubEnv(
      "ELECTRON_BUILDER_BINARIES_MIRROR",
      "https://mirror.example.com/",
    );
    expect(getBinariesMirrorUrl("any/repo")).toBe(
      "https://mirror.example.com/",
    );
  });

  test("npm_package_config_electron_builder_binaries_mirror is recognised", ({
    expect,
  }) => {
    vi.stubEnv(
      "npm_package_config_electron_builder_binaries_mirror",
      "https://package-config.example.com/",
    );
    expect(getBinariesMirrorUrl("any/repo")).toBe(
      "https://package-config.example.com/",
    );
  });

  test("npm_config_electron_builder_binaries_mirror (lowercase) is recognised", ({
    expect,
  }) => {
    vi.stubEnv(
      "npm_config_electron_builder_binaries_mirror",
      "https://lowercase.example.com/",
    );
    expect(getBinariesMirrorUrl("any/repo")).toBe(
      "https://lowercase.example.com/",
    );
  });

  test("NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR (uppercase) is recognised", ({
    expect,
  }) => {
    vi.stubEnv(
      "NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR",
      "https://uppercase.example.com/",
    );
    expect(getBinariesMirrorUrl("any/repo")).toBe(
      "https://uppercase.example.com/",
    );
  });

  test("priority: NPM_CONFIG_ > npm_config_ > npm_package_config_ > ELECTRON_BUILDER_BINARIES_MIRROR", ({
    expect,
  }) => {
    vi.stubEnv(
      "ELECTRON_BUILDER_BINARIES_MIRROR",
      "https://priority-4.example.com/",
    );
    vi.stubEnv(
      "npm_package_config_electron_builder_binaries_mirror",
      "https://priority-3.example.com/",
    );
    vi.stubEnv(
      "npm_config_electron_builder_binaries_mirror",
      "https://priority-2.example.com/",
    );
    vi.stubEnv(
      "NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR",
      "https://priority-1.example.com/",
    );
    expect(getBinariesMirrorUrl("any/repo")).toBe(
      "https://priority-1.example.com/",
    );
  });

  test("npm_config_ beats npm_package_config_ when NPM_CONFIG_ is absent", ({
    expect,
  }) => {
    vi.stubEnv("NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR", ""); // ensure higher-priority var is absent
    vi.stubEnv(
      "npm_package_config_electron_builder_binaries_mirror",
      "https://priority-3.example.com/",
    );
    vi.stubEnv(
      "npm_config_electron_builder_binaries_mirror",
      "https://priority-2.example.com/",
    );
    expect(getBinariesMirrorUrl("any/repo")).toBe(
      "https://priority-2.example.com/",
    );
  });
});

// ─── shouldRetryDownloadError ─────────────────────────────────────────────────

// Regression tests for the CI failures of 2026-08-12 (GitHub release-asset 503s /
// connection resets): @electron/get v5's FetchDownloader throws its own `HTTPError extends Error`
// (name "HTTPError", fetch Response on `.response`, NO `.code`), and undici wraps socket errors in
// `TypeError: fetch failed` with the code on `error.cause.code`. Neither shape matched the old
// shouldRetry predicate, so transient download failures got zero retries.
describe("shouldRetryDownloadError", () => {
  /** Mirrors @electron/get v5's HTTPError shape (Error subclass, name "HTTPError", `.response`, no `.code`). */
  function electronGetHttpError(status: number): Error {
    const e = new Error(
      `Response code ${status} for https://example.com/electron.zip`,
    );
    e.name = "HTTPError";
    (e as any).response = {
      status,
      statusText: "whatever",
      url: "https://example.com/electron.zip",
    };
    return e;
  }

  /** Mirrors undici's fetch error shape: `TypeError: fetch failed` with the real cause nested. */
  function undiciFetchFailed(causeCode: string): TypeError {
    const e = new TypeError("fetch failed");
    (e as any).cause = Object.assign(new Error("underlying failure"), {
      code: causeCode,
    });
    return e;
  }

  test("retries builder-util-runtime HttpError on 5xx, not on 4xx", ({
    expect,
  }) => {
    expect(shouldRetryDownloadError(new HttpError(503))).toBe(true);
    expect(shouldRetryDownloadError(new HttpError(500))).toBe(true);
    expect(shouldRetryDownloadError(new HttpError(404))).toBe(false);
  });

  test("retries @electron/get HTTPError on 5xx and 429", ({ expect }) => {
    expect(shouldRetryDownloadError(electronGetHttpError(503))).toBe(true);
    expect(shouldRetryDownloadError(electronGetHttpError(502))).toBe(true);
    expect(shouldRetryDownloadError(electronGetHttpError(500))).toBe(true);
    expect(shouldRetryDownloadError(electronGetHttpError(429))).toBe(true);
  });

  test("does not retry @electron/get HTTPError on non-transient statuses", ({
    expect,
  }) => {
    expect(shouldRetryDownloadError(electronGetHttpError(404))).toBe(false);
    expect(shouldRetryDownloadError(electronGetHttpError(403))).toBe(false);
    expect(shouldRetryDownloadError(electronGetHttpError(400))).toBe(false);
  });

  test("does not retry an HTTPError-named error without a usable response status", ({
    expect,
  }) => {
    const e = new Error("mystery");
    e.name = "HTTPError";
    expect(shouldRetryDownloadError(e)).toBe(false);
  });

  test("retries undici 'fetch failed' with a transient code on error.cause.code", ({
    expect,
  }) => {
    for (const code of [
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
      "ECONNRESET",
      "ETIMEDOUT",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "EPIPE",
    ]) {
      expect(shouldRetryDownloadError(undiciFetchFailed(code)), code).toBe(
        true,
      );
    }
  });

  test("does not retry undici 'fetch failed' with a non-transient cause code", ({
    expect,
  }) => {
    expect(shouldRetryDownloadError(undiciFetchFailed("ERR_INVALID_URL"))).toBe(
      false,
    );
    expect(shouldRetryDownloadError(new TypeError("fetch failed"))).toBe(false); // no cause at all
  });

  test("retries plain errors with a transient code directly on error.code", ({
    expect,
  }) => {
    expect(
      shouldRetryDownloadError(
        Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      ),
    ).toBe(true);
    expect(
      shouldRetryDownloadError(
        Object.assign(new Error("dns"), { code: "ENOTFOUND" }),
      ),
    ).toBe(true);
    expect(
      shouldRetryDownloadError(
        Object.assign(new Error("gone"), { code: "ENOENT" }),
      ),
    ).toBe(true);
  });

  test("does not retry generic errors, non-transient codes, or nullish values", ({
    expect,
  }) => {
    expect(shouldRetryDownloadError(new Error("dest already exists"))).toBe(
      false,
    );
    expect(
      shouldRetryDownloadError(
        Object.assign(new Error("denied"), { code: "EACCES" }),
      ),
    ).toBe(false);
    expect(shouldRetryDownloadError(null)).toBe(false);
    expect(shouldRetryDownloadError(undefined)).toBe(false);
  });
});

// ─── retryDownload ────────────────────────────────────────────────────────────

describe("retryDownload", () => {
  // undici is a dependency of app-builder-lib, not of the test package
  const { Agent } = createRequire(require.resolve("app-builder-lib"))("undici");

  /**
   * HTTP server that stalls its first `stalledRequests` requests and answers "ok" afterwards.
   * A stalled request gets no response at all, or headers and a partial body with `stallMidBody`.
   */
  async function startStallingServer(
    stalledRequests: number,
    stallMidBody = false,
  ) {
    let requests = 0;
    const server = http.createServer((_req, res) => {
      if (++requests > stalledRequests) {
        res.end("ok");
      } else if (stallMidBody) {
        res.writeHead(200, { "content-length": "1000" });
        res.write("partial");
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    return {
      url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/toolset.tar.gz`,
      requests: () => requests,
      close: () => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      },
    };
  }

  const download = (url: string) => (signal: AbortSignal) =>
    fetch(url, { signal }).then((it) => it.text());

  test("retries a stalled attempt with a fresh timeout signal", async ({
    expect,
  }) => {
    const server = await startStallingServer(1);
    try {
      // the second attempt has to complete within this timeout too, which 300 ms did not always allow on a busy CI runner
      expect(
        await retryDownload(download(server.url), { attemptTimeoutMs: 1500 }),
      ).toBe("ok");
      expect(server.requests()).toBe(2);
    } finally {
      await server.close();
    }
  });

  test("gives up after a second stall", async ({ expect }) => {
    const server = await startStallingServer(Infinity);
    try {
      await expect(
        retryDownload(download(server.url), { attemptTimeoutMs: 300 }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(server.requests()).toBe(2);
    } finally {
      await server.close();
    }
  });

  test("does not retry when the caller's signal aborts", async ({ expect }) => {
    const server = await startStallingServer(Infinity);
    try {
      await expect(
        retryDownload(download(server.url), {
          callerSignal: AbortSignal.timeout(300),
        }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(server.requests()).toBe(1);
    } finally {
      await server.close();
    }
  });

  // These two leave the attempt timeout at its 10 min default, so only undici's own timeouts can end the stall.
  test("retries an attempt undici drops for sending no headers", async ({
    expect,
  }) => {
    const server = await startStallingServer(1);
    const dispatcher = new Agent({ headersTimeout: 300 });
    try {
      const downloadText = (signal: AbortSignal) =>
        fetch(server.url, { signal, dispatcher } as RequestInit).then((it) =>
          it.text(),
        );
      expect(await retryDownload(downloadText)).toBe("ok");
      expect(server.requests()).toBe(2);
    } finally {
      await dispatcher.destroy();
      await server.close();
    }
  });

  test("retries an attempt undici drops for a silent body, then gives up", async ({
    expect,
  }) => {
    const server = await startStallingServer(Infinity, true);
    const dispatcher = new Agent({ bodyTimeout: 300 });
    try {
      const downloadText = (signal: AbortSignal) =>
        fetch(server.url, { signal, dispatcher } as RequestInit).then((it) =>
          it.text(),
        );
      await expect(retryDownload(downloadText)).rejects.toMatchObject({
        cause: { code: "UND_ERR_BODY_TIMEOUT" },
      });
      expect(server.requests()).toBe(2);
    } finally {
      await dispatcher.destroy();
      await server.close();
    }
  });
});

// ─── Shared temp cache dir for functional tests ───────────────────────────────

const sharedCacheTmpDir = new TmpDir("eb-electronGet-test");
let testCacheDir: string;

beforeAll(async () => {
  testCacheDir = await sharedCacheTmpDir.createTempDir();
  process.env.ELECTRON_BUILDER_CACHE = testCacheDir;
});

afterAll(async () => {
  await sharedCacheTmpDir.cleanup();
});

// ─── downloadArtifact: generic artifacts (.tar.gz) ───────────────────────────

// https://github.com/electron-userland/electron-builder-binaries/releases/tag/appimage%401.0.3
const APPIMAGE_RELEASE = "appimage@1.0.3";
const APPIMAGE_FILE = "appimage-tools-runtime-20251108.tar.gz";
const APPIMAGE_SHA256 =
  "84021a78ee214ae6fd33a2d62a92ba25542dd10bc86bf117a9b2d0bba44e7665";
const DOWNLOAD_TIMEOUT = { timeout: 120_000 };

// sequential: tests share the same extractDir (same release + file + mirror → same hash suffix).
// Running them concurrently causes proper-lockfile contention: the first download holds the lock
// longer than the retry budget allows. Sequential order ensures test 1 writes the complete state
// before tests 2 and 3 run, so they hit the pre-lock cache fast-path instead of waiting on the lock.
describe("downloadBuilderToolset", { concurrent: false }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test(
    "downloadArtifact: downloads and extracts appimage@1.0.3 tar.gz with sha256 checksum",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      const result = await downloadBuilderToolset({
        releaseName: APPIMAGE_RELEASE,
        filenameWithExt: APPIMAGE_FILE,
        checksums: { [APPIMAGE_FILE]: APPIMAGE_SHA256 },
      });

      expect(typeof result).toBe("string");

      const stat = await fs.stat(result);
      expect(stat.isDirectory()).toBe(true);

      const entries = await fs.readdir(result);
      expect(entries.length).toBeGreaterThan(0);

      // appimage-tools always contains these binaries
      expect(entries).toContain("mksquashfs");
      expect(entries).toContain("desktop-file-validate");
    },
  );

  test(
    "downloadArtifact: second call returns same cached path without re-downloading",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      const first = await downloadBuilderToolset({
        releaseName: APPIMAGE_RELEASE,
        filenameWithExt: APPIMAGE_FILE,
        checksums: { [APPIMAGE_FILE]: APPIMAGE_SHA256 },
      });
      const second = await downloadBuilderToolset({
        releaseName: APPIMAGE_RELEASE,
        filenameWithExt: APPIMAGE_FILE,
        checksums: { [APPIMAGE_FILE]: APPIMAGE_SHA256 },
      });

      expect(first).toBe(second);
      // state file must record complete to prove it was not re-extracted
      const stateRaw = await fs.readFile(`${first}.state`, "utf-8");
      expect(JSON.parse(stateRaw).state).toBe(CacheState.complete);
    },
  );

  test(
    "downloadArtifact: respects ELECTRON_BUILDER_BINARIES_MIRROR env var",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      vi.stubEnv(
        "ELECTRON_BUILDER_BINARIES_MIRROR",
        "https://github.com/electron-userland/electron-builder-binaries/releases/download/",
      );

      const result = await downloadBuilderToolset({
        releaseName: APPIMAGE_RELEASE,
        filenameWithExt: APPIMAGE_FILE,
        checksums: { [APPIMAGE_FILE]: APPIMAGE_SHA256 },
      });

      expect(typeof result).toBe("string");
      const stat = await fs.stat(result);
      expect(stat.isDirectory()).toBe(true);
    },
  );

  test(
    "downloadArtifact: rejects when sha256 checksum does not match",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      // Use a different release name (1.0.2 vs 1.0.3) so this test gets its own cold cache entry.
      // The cache-hit path skips checksum validation entirely, so we must avoid a pre-populated cache.
      await expect(
        downloadBuilderToolset({
          releaseName: "appimage@1.0.2",
          filenameWithExt: APPIMAGE_FILE,
          checksums: {
            [APPIMAGE_FILE]:
              "0000000000000000000000000000000000000000000000000000000000000000",
          },
        }),
      ).rejects.toThrow();
    },
  );

  // Regression test for https://github.com/electron-userland/electron-builder/issues/9752
  // @electron/get's mirrorVar() checks ELECTRON_MIRROR before opts.mirror, so passing
  // mirrorOptions.mirror would let ELECTRON_MIRROR silently override the builder-binaries URL.
  // Using resolveAssetURL bypasses that env var check entirely.
  // This test routes downloads through a local server and verifies the server is hit (not
  // ELECTRON_MIRROR's unreachable URL), proving resolveAssetURL controls the final fetch target.
  test(
    "ELECTRON_MIRROR env var does not corrupt builder-binaries download URL (#9752)",
    { timeout: 15_000 },
    async ({ expect, tmpDir }) => {
      const freshTestCache = await tmpDir.createTempDir();
      vi.stubEnv("ELECTRON_BUILDER_CACHE", freshTestCache);
      // Point ELECTRON_MIRROR at an unreachable address — if @electron/get used it instead of
      // resolveAssetURL, the fetch would fail with ECONNREFUSED before reaching any assertion.
      vi.stubEnv("ELECTRON_MIRROR", "http://127.0.0.1:1/");

      const servedArchive = path.join(freshTestCache, "served.tar.gz");
      await createMinimalTarGz(servedArchive, { placeholder: "ok" });
      const server = await startArtifactServer(servedArchive);
      vi.stubEnv(
        "ELECTRON_BUILDER_BINARIES_MIRROR",
        `http://127.0.0.1:${server.port}/`,
      );

      try {
        await downloadBuilderToolset({
          releaseName: "dmg-builder@1.2.2",
          filenameWithExt: "dmgbuild-bundle-arm64-75c8a6c.tar.gz",
        });
        // Our local server was hit — resolveAssetURL determined the URL, not ELECTRON_MIRROR
        expect(server.requestedPaths.length).toBeGreaterThan(0);
        expect(
          server.requestedPaths.some((p) => p.includes("dmg-builder@1.2.2")),
        ).toBe(true);
      } finally {
        await server.close();
      }
    },
  );

  // Regression test for https://github.com/electron-userland/electron-builder/issues/10002
  // Snap template toolsets ship as .tar.7z; extractArchive routed them through the plain .7z
  // branch, leaving a single inner .tar in the toolset dir instead of the template contents,
  // so every default-config snap built with 26.15.0-26.15.6 silently failed at launch.
  // Also asserts the cache dir name now strips the full ".tar.7z" extension — a deliberate
  // rename that busts caches poisoned by the broken extraction (the old "<name>.tar-<hash>"
  // dirs pass the cache-complete check and would otherwise never be re-extracted).
  test(
    "toolset .tar.7z is extracted through both layers and gets a cache-busting dir name (#10002)",
    { timeout: 120_000 },
    async ({ expect, tmpDir }) => {
      // Resolve 7za before stubbing the mirror env vars: extractArchive needs it, and resolving it
      // afterwards would try to download the 7zip toolset from our fixture server.
      const { getPath7za } = await import("app-builder-lib/src/toolsets/7zip");
      const cmd7za = await getPath7za();

      // Craft a fixture mirroring snap-template-electron-*.tar.7z: a 7z layer around a tar with
      // "./"-prefixed entries and a mode-755 desktop-init.sh at the root.
      const fixtureDir = await tmpDir.createTempDir();
      const contentDir = path.join(fixtureDir, "content");
      await fs.mkdir(path.join(contentDir, "usr", "share"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(contentDir, "desktop-init.sh"),
        "#!/bin/bash\ntrue\n",
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(contentDir, "usr", "share", "marker.txt"),
        "ok",
      );
      const innerTar = path.join(fixtureDir, "snap-template-test-amd64.tar");
      // explicit "./"-prefixed entries so node-tar stores "./"-prefixed names like the real template tars
      await tar.create(
        { file: innerTar, cwd: contentDir },
        (await fs.readdir(contentDir)).map((e) => `./${e}`),
      );
      const servedArchive = path.join(
        fixtureDir,
        "snap-template-test-amd64.tar.7z",
      );
      await exec(cmd7za, ["a", "-t7z", servedArchive, innerTar]);

      const freshTestCache = await tmpDir.createTempDir();
      vi.stubEnv("ELECTRON_BUILDER_CACHE", freshTestCache);
      const server = await startArtifactServer(servedArchive);
      vi.stubEnv(
        "ELECTRON_BUILDER_BINARIES_MIRROR",
        `http://127.0.0.1:${server.port}/`,
      );

      try {
        const result = await downloadBuilderToolset({
          releaseName: "snap-template-test",
          filenameWithExt: "snap-template-test-amd64.tar.7z",
        });

        // both layers extracted: template files at the toolset root, no stray inner .tar
        const entries = await fs.readdir(result);
        expect(entries).toContain("desktop-init.sh");
        expect(entries).toContain("usr");
        expect(entries.filter((e) => e.endsWith(".tar"))).toEqual([]);
        expect(
          await fs.readFile(
            path.join(result, "usr", "share", "marker.txt"),
            "utf-8",
          ),
        ).toBe("ok");

        // cache-busting dir name: full ".tar.7z" stripped (26.15.x stripped only ".7z",
        // producing "<name>.tar-<hash>" dirs that hold the broken single-tar extraction)
        expect(path.basename(result)).toMatch(/^snap-template-test-amd64-/);
        expect(path.basename(result)).not.toContain(".tar");
      } finally {
        await server.close();
      }
    },
  );
});

// ─── downloadBuilderToolset: filenameWithExt validation ──────────────────────

describe("downloadBuilderToolset: filenameWithExt validation", () => {
  const cases: Array<[string, string]> = [
    ["Unix path separator", "subdir/evil.tar.gz"],
    ["Windows path separator", "subdir\\evil.tar.gz"],
    ["dotdot traversal", "../etc/passwd"],
    ["dotdot embedded", "foo/../bar.tar.gz"],
  ];
  for (const [label, filenameWithExt] of cases) {
    test(`rejects unsafe filenameWithExt: ${label}`, async ({ expect }) => {
      await expect(
        downloadBuilderToolset({ releaseName: "x", filenameWithExt }),
      ).rejects.toThrow(/unsafe filenameWithExt/);
    });
  }
});

// ─── Toolset archive cache (no network) ──────────────────────────────────────

describe("toolset archive cache", { concurrent: false }, () => {
  let freshCache: string;

  beforeEach(async (context) => {
    freshCache = await context.tmpDir.createTempDir();
    vi.stubEnv("ELECTRON_BUILDER_CACHE", freshCache);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Seed the archive cache path that downloadBuilderToolset checks before hitting @electron/get.
  // Then point the mirror at an unreachable address — if downloadArtifact were called, the fetch
  // would throw ECONNREFUSED, failing the test. Passing proves the archive cache was used.
  test("uses pre-existing archive and does not call downloadArtifact", async ({
    expect,
  }) => {
    const releaseName = "cache-test@0.1";
    const fileName = "cache-artifact.tar.gz";
    const archiveCachePath = path.join(freshCache, releaseName, fileName);
    await fs.mkdir(path.dirname(archiveCachePath), { recursive: true });
    await createMinimalTarGz(archiveCachePath, { sentinel: "ok" });

    // Dead man's switch: any network call would ECONNREFUSED immediately (port 1 is never open)
    vi.stubEnv("ELECTRON_BUILDER_BINARIES_MIRROR", "http://127.0.0.1:1/");

    const result = await downloadBuilderToolset({
      releaseName,
      filenameWithExt: fileName,
    });

    const entries = await fs.readdir(result);
    expect(entries).toContain("sentinel");
  });

  test("re-downloads and replaces archive when checksum does not match", async ({
    expect,
  }) => {
    const releaseName = "checksum-test@0.1";
    const fileName = "bad-checksum.tar.gz";
    const archiveCachePath = path.join(freshCache, releaseName, fileName);
    await fs.mkdir(path.dirname(archiveCachePath), { recursive: true });
    // Write a corrupt (wrong-checksum) archive
    await fs.writeFile(archiveCachePath, "corrupt data");

    // Dead man's switch: re-download is attempted → ECONNREFUSED proves the call happened
    vi.stubEnv("ELECTRON_BUILDER_BINARIES_MIRROR", "http://127.0.0.1:1/");

    const correctSha256 =
      "0000000000000000000000000000000000000000000000000000000000000000";
    await expect(
      downloadBuilderToolset({
        releaseName,
        filenameWithExt: fileName,
        checksums: { [fileName]: correctSha256 },
      }),
    ).rejects.toThrow();
  });

  test("persists downloaded archive to cache so subsequent builds skip the download", async ({
    expect,
  }) => {
    const releaseName = "persist-test@0.1";
    const fileName = "persist-artifact.tar.gz";
    const archiveCachePath = path.join(freshCache, releaseName, fileName);

    // Archive served from local server for the first download
    const networkArchive = path.join(
      freshCache,
      "fake-network-download.tar.gz",
    );
    await createMinimalTarGz(networkArchive, { "network-file": "content" });
    const server = await startArtifactServer(networkArchive);
    vi.stubEnv(
      "ELECTRON_BUILDER_BINARIES_MIRROR",
      `http://127.0.0.1:${server.port}/`,
    );

    try {
      // First call: downloads from server and persists to archive cache
      await downloadBuilderToolset({ releaseName, filenameWithExt: fileName });
      const downloadCount = server.requestedPaths.length;
      expect(downloadCount).toBeGreaterThan(0);
      await expect(fs.access(archiveCachePath)).resolves.toBeUndefined();

      // Simulate a fresh build: delete the extract dir and @electron/get's download cache so
      // that only the archive cache (archiveCachePath) can satisfy the second call without network.
      const releaseEntries = await fs.readdir(
        path.join(freshCache, releaseName),
      );
      const extractDirs = releaseEntries
        .filter((e) => e !== fileName && !e.endsWith(".state"))
        .map((e) => path.join(freshCache, releaseName, e));
      for (const d of extractDirs) {
        await fs.rm(d, { recursive: true, force: true });
      }
      await fs.rm(path.join(freshCache, "downloads"), {
        recursive: true,
        force: true,
      });

      // Second call: archive cache hit — no new requests to the server
      const result2 = await downloadBuilderToolset({
        releaseName,
        filenameWithExt: fileName,
      });
      expect(server.requestedPaths.length).toBe(downloadCount);
      const entries = await fs.readdir(result2);
      expect(entries).toContain("network-file");
    } finally {
      await server.close();
    }
  });

  // Regression: concurrent builds requesting the SAME toolset (e.g. rpm x64 + rpm armv7l both
  // needing fpm) resolve to the same extractDir and contend on one lock. Before the fix the
  // unlocked pre-lock fs.mkdir(extractDir) raced a lock-holder's fs.rm(extractDir) cleanup and
  // threw `ENOENT: ... mkdir '<cache>/<release>/<artifact>-<hash>'`. All callers must now resolve,
  // and the lock must serialize them down to a single network download (also covering the
  // cross-worker case, where an in-process promise cache could not help).
  test("concurrent downloads of the same artifact all resolve and dedupe to one download", async ({
    expect,
  }) => {
    const releaseName = "concurrent-test@0.1";
    const fileName = "concurrent-artifact.tar.gz";

    const networkArchive = path.join(
      freshCache,
      "concurrent-network-download.tar.gz",
    );
    await createMinimalTarGz(networkArchive, { sentinel: "ok" });
    const server = await startArtifactServer(networkArchive);
    vi.stubEnv(
      "ELECTRON_BUILDER_BINARIES_MIRROR",
      `http://127.0.0.1:${server.port}/`,
    );

    try {
      const results = await Promise.all(
        Array.from({ length: 12 }, () =>
          downloadBuilderToolset({ releaseName, filenameWithExt: fileName }),
        ),
      );

      // Every caller resolved (no ENOENT race) to the same valid extract dir
      for (const result of results) {
        const entries = await fs.readdir(result);
        expect(entries).toContain("sentinel");
      }
      expect(new Set(results).size).toBe(1);

      // The lock serialized the work: the winner downloaded once; the rest hit the completed cache.
      expect(server.requestedPaths.length).toBe(1);
    } finally {
      await server.close();
    }
  });
});

// ─── Checksum formats: SHA-256 hex vs base64 SHA-512 (#10040) ────────────────

// The base64 SHA-512 checksums v26 used for all toolsets cannot be parsed by @electron/get's sumchecker (SHA-256 hex
// only), so downloadBuilderToolset verifies those itself, after the download and before the archive is cached or extracted.
// Every test routes downloads to a local server (or a dead port) and counts the requests, so no network is touched.
describe(
  "downloadBuilderToolset checksum formats (#10040)",
  { concurrent: false },
  () => {
    const digestOf = (
      data: Buffer | string,
      algorithm: "sha256" | "sha512",
      encoding: "hex" | "base64",
    ) => createHash(algorithm).update(data).digest(encoding);

    let freshCache: string;

    beforeEach(async (context) => {
      freshCache = await context.tmpDir.createTempDir({
        prefix: "eb-checksum-format-test",
      });
      vi.stubEnv("ELECTRON_BUILDER_CACHE", freshCache);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function serveFixture(files: Record<string, string>) {
      const fixture = path.join(freshCache, "fixture.tar.gz");
      await createMinimalTarGz(fixture, files);
      const server = await startArtifactServer(fixture);
      vi.stubEnv(
        "ELECTRON_BUILDER_BINARIES_MIRROR",
        `http://127.0.0.1:${server.port}/`,
      );
      return { server, data: await fs.readFile(fixture) };
    }

    test(
      "an uppercase SHA-256 hex is lowercased and verified by @electron/get",
      DOWNLOAD_TIMEOUT,
      async ({ expect }) => {
        const { server, data } = await serveFixture({ sentinel: "sha256-ok" });
        const fileName = "sha256-artifact.tar.gz";
        try {
          const result = await downloadBuilderToolset({
            releaseName: "sha256-upper@0.1",
            filenameWithExt: fileName,
            checksums: {
              [fileName]: digestOf(data, "sha256", "hex").toUpperCase(),
            },
          });
          expect(await fs.readdir(result)).toContain("sentinel");
          expect(server.requestedPaths.length).toBe(1);
        } finally {
          await server.close();
        }
      },
    );

    test(
      "a SHA-256 hex mismatch is still reported by @electron/get, not by the SHA-512 verification",
      DOWNLOAD_TIMEOUT,
      async ({ expect }) => {
        const { server } = await serveFixture({ sentinel: "served-bytes" });
        const fileName = "sha256-corrupt.tar.gz";
        try {
          const error = await downloadBuilderToolset({
            releaseName: "sha256-mismatch@0.1",
            filenameWithExt: fileName,
            checksums: { [fileName]: digestOf("other bytes", "sha256", "hex") },
          }).catch((e) => e);
          expect(error).toBeInstanceOf(Error);
          expect(error.message).not.toMatch(/checksum mismatch for/);
          expect(server.requestedPaths.length).toBeGreaterThan(0);
        } finally {
          await server.close();
        }
      },
    );

    test(
      "a base64 SHA-512 download is verified by electron-builder, cached and extracted",
      DOWNLOAD_TIMEOUT,
      async ({ expect }) => {
        const { server, data } = await serveFixture({ sentinel: "sha512-ok" });
        const releaseName = "sha512-happy@0.1";
        const fileName = "sha512-artifact.tar.gz";
        try {
          // sumchecker cannot parse base64, so this only succeeds if @electron/get's validation is bypassed and ours runs instead
          const result = await downloadBuilderToolset({
            releaseName,
            filenameWithExt: fileName,
            checksums: { [fileName]: digestOf(data, "sha512", "base64") },
          });
          expect(await fs.readdir(result)).toContain("sentinel");
        } finally {
          await server.close();
        }
        // the verified archive was persisted to the archive cache
        expect(
          Buffer.compare(
            await fs.readFile(path.join(freshCache, releaseName, fileName)),
            data,
          ),
        ).toBe(0);
      },
    );

    test(
      "a base64 SHA-512 mismatch throws with expected and actual and removes the download",
      DOWNLOAD_TIMEOUT,
      async ({ expect }) => {
        const { server, data } = await serveFixture({
          sentinel: "served-bytes",
        });
        const releaseName = "sha512-mismatch@0.1";
        const fileName = "sha512-corrupt.tar.gz";
        const wrongSha512 = digestOf(
          "some other content entirely",
          "sha512",
          "base64",
        );
        try {
          const error = await downloadBuilderToolset({
            releaseName,
            filenameWithExt: fileName,
            checksums: { [fileName]: wrongSha512 },
          }).catch((e) => e);
          expect(error.message).toMatch(
            /sha512 checksum mismatch for sha512-corrupt\.tar\.gz/,
          );
          expect(error.message).toContain(wrongSha512);
          expect(error.message).toContain(digestOf(data, "sha512", "base64"));
          expect(error.message).toContain(
            "The corrupted download has been removed",
          );
        } finally {
          await server.close();
        }
        // the corrupted download survives nowhere: neither in @electron/get's download cache nor in the archive cache,
        // and nothing was extracted
        const leftovers = (await fs.readdir(freshCache, { recursive: true }))
          .map(String)
          .filter((p) => p.endsWith(fileName));
        expect(leftovers).toEqual([]);
        const extracted = (
          await fs.readdir(path.join(freshCache, releaseName))
        ).filter(
          (e) =>
            !e.endsWith(".lock") &&
            !e.endsWith(".state") &&
            !e.endsWith(".tmp"),
        );
        for (const dir of extracted) {
          expect(
            await fs.readdir(path.join(freshCache, releaseName, dir)),
          ).toEqual([]);
        }
      },
    );

    test.for([
      [
        "an unrecognized value",
        { "artifact.tar.gz": "clearly-not-a-checksum" },
        /must be the SHA-256 of the archive as 64 hex characters/,
      ],
      [
        "a sha256: prefixed value",
        { "artifact.tar.gz": `sha256:${"a".repeat(64)}` },
        /must be the SHA-256/,
      ],
      [
        "mixed formats",
        {
          "artifact.tar.gz":
            "84021a78ee214ae6fd33a2d62a92ba25542dd10bc86bf117a9b2d0bba44e7665",
          "other.tar.gz":
            "VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q==",
        },
        /mix formats/,
      ],
      [
        "a SHA-512 table without an entry for the file",
        {
          "other.tar.gz":
            "VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q==",
        },
        /No checksum for "artifact\.tar\.gz"/,
      ],
    ] as const)(
      "%s fails fast, before anything is downloaded",
      async ([, checksums, message], { expect }) => {
        const { server } = await serveFixture({ sentinel: "never-served" });
        try {
          await expect(
            downloadBuilderToolset({
              releaseName: "bad-format@0.1",
              filenameWithExt: "artifact.tar.gz",
              checksums: { ...checksums },
            }),
          ).rejects.toThrow(message);
          expect(server.requestedPaths).toEqual([]);
        } finally {
          await server.close();
        }
      },
    );

    test("an archive cache hit is verified with a base64 SHA-512 (no download)", async ({
      expect,
    }) => {
      const releaseName = "sha512-cache@0.1";
      const fileName = "sha512-cached.tar.gz";
      const archiveCachePath = path.join(freshCache, releaseName, fileName);
      await fs.mkdir(path.dirname(archiveCachePath), { recursive: true });
      await createMinimalTarGz(archiveCachePath, { sentinel: "cached-sha512" });
      // Dead man's switch: any download attempt fails with ECONNREFUSED (port 1 is never open)
      vi.stubEnv("ELECTRON_BUILDER_BINARIES_MIRROR", "http://127.0.0.1:1/");

      const result = await downloadBuilderToolset({
        releaseName,
        filenameWithExt: fileName,
        checksums: {
          [fileName]: digestOf(
            await fs.readFile(archiveCachePath),
            "sha512",
            "base64",
          ),
        },
      });
      expect(await fs.readdir(result)).toContain("sentinel");
    });

    test(
      "an archive cache entry failing its base64 SHA-512 is discarded and re-downloaded",
      DOWNLOAD_TIMEOUT,
      async ({ expect }) => {
        const { server, data } = await serveFixture({ sentinel: "pristine" });
        const releaseName = "sha512-stale-cache@0.1";
        const fileName = "sha512-stale.tar.gz";
        const archiveCachePath = path.join(freshCache, releaseName, fileName);
        await fs.mkdir(path.dirname(archiveCachePath), { recursive: true });
        await fs.writeFile(archiveCachePath, "corrupt data");
        try {
          const result = await downloadBuilderToolset({
            releaseName,
            filenameWithExt: fileName,
            checksums: { [fileName]: digestOf(data, "sha512", "base64") },
          });
          expect(await fs.readdir(result)).toContain("sentinel");
          expect(server.requestedPaths.length).toBe(1);
        } finally {
          await server.close();
        }
        // the stale archive was replaced by the verified download
        expect(Buffer.compare(await fs.readFile(archiveCachePath), data)).toBe(
          0,
        );
      },
    );
  },
);

// ─── Seeded SHASUMS256 checksums (air-gapped builds, #10039) ─────────────────

// Without inline checksums, @electron/get fetches SHASUMS256.txt with a hardcoded
// cacheMode: Bypass on every build — even artifact cache hits — which breaks air-gapped
// builds. These tests cover the seeded-SHASUMS lookup that suppresses that fetch.
describe("seeded SHASUMS256 checksums", () => {
  const VERSION = "35.0.0";
  const ZIP_NAME = `electron-v${VERSION}-linux-x64.zip`;
  const ZIP_HASH =
    "877617029f4c0f2b24f3805a1c3554ba166fda65c4e88df9480ae7b6ffa26a22";
  const OTHER_HASH =
    "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("parseChecksumFile", () => {
    test("parses binary-mode lines (<hash> *<filename>)", ({ expect }) => {
      const parsed = parseChecksumFile(
        `${ZIP_HASH} *${ZIP_NAME}\n${OTHER_HASH} *electron-v${VERSION}-linux-arm64.zip\n`,
      );
      expect(parsed).toEqual({
        [ZIP_NAME]: ZIP_HASH,
        [`electron-v${VERSION}-linux-arm64.zip`]: OTHER_HASH,
      });
    });

    test("parses text-mode lines (<hash>  <filename>)", ({ expect }) => {
      const parsed = parseChecksumFile(`${ZIP_HASH}  ${ZIP_NAME}`);
      expect(parsed).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });

    test("handles CRLF line endings", ({ expect }) => {
      const parsed = parseChecksumFile(
        `${ZIP_HASH} *${ZIP_NAME}\r\n${OTHER_HASH} *other.zip\r\n`,
      );
      expect(parsed[ZIP_NAME]).toBe(ZIP_HASH);
      expect(parsed["other.zip"]).toBe(OTHER_HASH);
    });

    test("normalises uppercase hashes to lowercase", ({ expect }) => {
      const parsed = parseChecksumFile(
        `${ZIP_HASH.toUpperCase()} *${ZIP_NAME}`,
      );
      expect(parsed[ZIP_NAME]).toBe(ZIP_HASH);
    });

    test("skips malformed lines", ({ expect }) => {
      const content = [
        "not a checksum line",
        "deadbeef *too-short-hash.zip",
        `${ZIP_HASH}`, // hash without filename
        "",
        `${ZIP_HASH} *${ZIP_NAME}`,
        `zz${ZIP_HASH.slice(2)} *non-hex.zip`,
      ].join("\n");
      expect(parseChecksumFile(content)).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });

    test("returns empty record for unusable content", ({ expect }) => {
      expect(parseChecksumFile("complete garbage\nanother bad line\n")).toEqual(
        {},
      );
    });
  });

  describe("resolveSeededChecksums", () => {
    test("returns null when no SHASUMS file is seeded", async ({
      expect,
      tmpDir,
    }) => {
      const cacheRoot = await tmpDir.createTempDir();
      expect(
        await resolveSeededChecksums(cacheRoot, VERSION, ZIP_NAME),
      ).toBeNull();
    });

    test("picks up SHASUMS256.txt-<version> at the cache root (flatpak-node-generator layout)", async ({
      expect,
      tmpDir,
    }) => {
      const cacheRoot = await tmpDir.createTempDir();
      await fs.writeFile(
        path.join(cacheRoot, `SHASUMS256.txt-${VERSION}`),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      expect(
        await resolveSeededChecksums(cacheRoot, VERSION, ZIP_NAME),
      ).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });

    test("falls back to plain SHASUMS256.txt at the cache root", async ({
      expect,
      tmpDir,
    }) => {
      const cacheRoot = await tmpDir.createTempDir();
      await fs.writeFile(
        path.join(cacheRoot, "SHASUMS256.txt"),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      expect(
        await resolveSeededChecksums(cacheRoot, VERSION, ZIP_NAME),
      ).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });

    test("versioned file wins over the plain file", async ({
      expect,
      tmpDir,
    }) => {
      const cacheRoot = await tmpDir.createTempDir();
      await fs.writeFile(
        path.join(cacheRoot, `SHASUMS256.txt-${VERSION}`),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      await fs.writeFile(
        path.join(cacheRoot, "SHASUMS256.txt"),
        `${OTHER_HASH} *${ZIP_NAME}\n`,
      );
      expect(
        await resolveSeededChecksums(cacheRoot, VERSION, ZIP_NAME),
      ).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });

    test("ignores a seeded file that has no entry for the requested artifact", async ({
      expect,
      tmpDir,
    }) => {
      const cacheRoot = await tmpDir.createTempDir();
      // e.g. a stale SHASUMS for a different Electron version — must not poison the config
      await fs.writeFile(
        path.join(cacheRoot, `SHASUMS256.txt-${VERSION}`),
        `${OTHER_HASH} *electron-v34.0.0-linux-x64.zip\n`,
      );
      expect(
        await resolveSeededChecksums(cacheRoot, VERSION, ZIP_NAME),
      ).toBeNull();
    });

    test("falls through to the plain file when the versioned file is unusable", async ({
      expect,
      tmpDir,
    }) => {
      const cacheRoot = await tmpDir.createTempDir();
      await fs.writeFile(
        path.join(cacheRoot, `SHASUMS256.txt-${VERSION}`),
        "malformed content\n",
      );
      await fs.writeFile(
        path.join(cacheRoot, "SHASUMS256.txt"),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      expect(
        await resolveSeededChecksums(cacheRoot, VERSION, ZIP_NAME),
      ).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });
  });

  describe("buildElectronArtifactConfig checksum wiring", () => {
    const baseOptions: ArtifactDownloadOptions = {
      artifactName: "electron",
      platformName: "linux",
      arch: "x64",
      version: VERSION,
    };

    test("injects seeded checksums when SHASUMS256.txt-<version> exists in the cache root", async ({
      expect,
      tmpDir,
    }) => {
      const cacheDir = await tmpDir.createTempDir();
      await fs.writeFile(
        path.join(cacheDir, `SHASUMS256.txt-${VERSION}`),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      const config = await buildElectronArtifactConfig({
        ...baseOptions,
        cacheDir,
      });
      expect(config.checksums).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });

    test("leaves checksums undefined when nothing is seeded", async ({
      expect,
      tmpDir,
    }) => {
      const cacheDir = await tmpDir.createTempDir();
      const config = await buildElectronArtifactConfig({
        ...baseOptions,
        cacheDir,
      });
      expect(config.checksums).toBeUndefined();
    });

    test("user-provided checksums win over the seeded file", async ({
      expect,
      tmpDir,
    }) => {
      const cacheDir = await tmpDir.createTempDir();
      await fs.writeFile(
        path.join(cacheDir, `SHASUMS256.txt-${VERSION}`),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      const userChecksums = { [ZIP_NAME]: OTHER_HASH };
      const config = await buildElectronArtifactConfig({
        ...baseOptions,
        cacheDir,
        options: { checksums: userChecksums },
      });
      expect(config.checksums).toEqual(userChecksums);
    });

    test("does not look up seeded checksums when unsafelyDisableChecksums is set", async ({
      expect,
      tmpDir,
    }) => {
      const cacheDir = await tmpDir.createTempDir();
      await fs.writeFile(
        path.join(cacheDir, `SHASUMS256.txt-${VERSION}`),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      const config = await buildElectronArtifactConfig({
        ...baseOptions,
        cacheDir,
        options: { unsafelyDisableChecksums: true },
      });
      expect(config.checksums).toBeUndefined();
    });

    test("without cacheDir, the seeded file is resolved from @electron/get's default cache root", async ({
      expect,
      skip,
      tmpDir,
    }) => {
      if (process.platform !== "linux") {
        skip(); // default root layout is asserted per-platform in the defaultElectronGetCacheRoot test
        return;
      }
      const xdgCache = await tmpDir.createTempDir();
      vi.stubEnv("XDG_CACHE_HOME", xdgCache);
      const electronCacheRoot = path.join(xdgCache, "electron");
      await fs.mkdir(electronCacheRoot, { recursive: true });
      await fs.writeFile(
        path.join(electronCacheRoot, `SHASUMS256.txt-${VERSION}`),
        `${ZIP_HASH} *${ZIP_NAME}\n`,
      );
      const config = await buildElectronArtifactConfig(baseOptions);
      expect(config.checksums).toEqual({ [ZIP_NAME]: ZIP_HASH });
    });
  });

  describe("defaultElectronGetCacheRoot", () => {
    test("matches @electron/get's documented per-platform default", ({
      expect,
    }) => {
      const result = defaultElectronGetCacheRoot();
      if (process.platform === "darwin") {
        expect(result).toBe(
          path.join(os.homedir(), "Library", "Caches", "electron"),
        );
      } else if (process.platform === "win32") {
        expect(result.toLowerCase()).toContain(
          path.join("electron", "Cache").toLowerCase(),
        );
      } else {
        expect(path.basename(result)).toBe("electron");
        expect(result).toBe(
          path.join(
            process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
            "electron",
          ),
        );
      }
    });
  });
});

// ─── downloadElectronArtifact: electron platform artifacts (.zip) ────────────

// Resolve electron platform/arch naming from Node process values
const electronPlatform =
  process.platform === "win32"
    ? "win32"
    : process.platform === "darwin"
      ? "darwin"
      : "linux";
const electronArch = process.arch === "arm64" ? "arm64" : "x64";

// Expected ffmpeg library filename by platform
const ffmpegLibName =
  electronPlatform === "darwin"
    ? "libffmpeg.dylib"
    : electronPlatform === "linux"
      ? "libffmpeg.so"
      : "ffmpeg.dll";

describe("downloadElectronArtifact", { concurrent: false }, () => {
  test(
    "downloads and extracts electron ffmpeg zip for current platform",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      const options: ArtifactDownloadOptions = {
        artifactName: "ffmpeg",
        platformName: electronPlatform,
        arch: electronArch,
        version: ELECTRON_VERSION,
      };

      const result = await downloadElectronArtifact(options);

      expect(typeof result).toBe("string");

      const stat = await fs.stat(result);
      expect(stat.isDirectory()).toBe(true);

      // ffmpeg zip puts the lib at the root of the archive
      const libPath = path.join(result, ffmpegLibName);
      const libStat = await fs.stat(libPath);
      expect(libStat.isFile()).toBe(true);
      expect(libStat.size).toBeGreaterThan(0);
    },
  );

  test(
    "downloadElectronArtifact: deduplicates concurrent calls for the same artifact",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      const options: ArtifactDownloadOptions = {
        artifactName: "ffmpeg",
        platformName: electronPlatform,
        arch: electronArch,
        version: ELECTRON_VERSION,
      };

      // Fire three concurrent downloads; all must resolve to the same path
      const [a, b, c] = await Promise.all([
        downloadElectronArtifact(options),
        downloadElectronArtifact(options),
        downloadElectronArtifact(options),
      ]);

      expect(a).toBe(b);
      expect(b).toBe(c);
    },
  );

  test(
    "downloadElectronArtifact: applies mirrorOptions.mirror override",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      const options: ArtifactDownloadOptions = {
        artifactName: "ffmpeg",
        platformName: electronPlatform,
        arch: electronArch,
        version: ELECTRON_VERSION,
        options: {
          mirrorOptions: {
            mirror: "https://github.com/electron/electron/releases/download/",
          },
        } satisfies ElectronGetOptions,
      };

      const result = await downloadElectronArtifact(options);

      expect(typeof result).toBe("string");
      const stat = await fs.stat(result);
      expect(stat.isDirectory()).toBe(true);
    },
  );

  test(
    "downloadElectronArtifact: unsafelyDisableChecksums:true skips checksum validation",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      const options: ArtifactDownloadOptions = {
        artifactName: "ffmpeg",
        platformName: electronPlatform,
        arch: electronArch,
        version: ELECTRON_VERSION,
        options: {
          unsafelyDisableChecksums: true,
        } satisfies ElectronGetOptions,
      };

      const result = await downloadElectronArtifact(options);
      expect(typeof result).toBe("string");
      await expect(fs.stat(result)).resolves.toBeDefined();
    },
  );

  test(
    "downloadElectronArtifact: forwards mirrorOptions to @electron/get",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      const options: ArtifactDownloadOptions = {
        artifactName: "ffmpeg",
        platformName: electronPlatform,
        arch: electronArch,
        version: ELECTRON_VERSION,
        options: {
          mirrorOptions: {
            mirror: "https://github.com/electron/electron/releases/download/",
          },
        } satisfies ElectronGetOptions,
      };

      const result = await downloadElectronArtifact(options);
      expect(typeof result).toBe("string");
      const stat = await fs.stat(result);
      expect(stat.isDirectory()).toBe(true);
      const libPath = path.join(result, ffmpegLibName);
      await expect(fs.stat(libPath)).resolves.toBeDefined();
    },
  );

  // Addresses #8687: building for arm64 on an x64 host (or vice-versa) failed because
  // electron.exe was not found after extraction. Verifies cross-arch downloads succeed.
  test(
    "downloadElectronArtifact: downloads ffmpeg for non-host arch (cross-arch build)",
    DOWNLOAD_TIMEOUT,
    async ({ expect }) => {
      if (electronPlatform === "win32") {
        // arm64 ffmpeg is not published separately for win32 in the same zip layout
        expect(true).toBe(true);
        return;
      }
      const crossArch = electronArch === "arm64" ? "x64" : "arm64";
      const options: ArtifactDownloadOptions = {
        artifactName: "ffmpeg",
        platformName: electronPlatform,
        arch: crossArch,
        version: ELECTRON_VERSION,
      };

      const result = await downloadElectronArtifact(options);
      expect(typeof result).toBe("string");
      const stat = await fs.stat(result);
      expect(stat.isDirectory()).toBe(true);
    },
  );

  // ─── downloadElectronArtifact: electron distribution zip (heavy) ──────────────

  test.heavy(
    "downloadElectronArtifact: downloads and extracts full electron distribution zip",
    { timeout: 300_000 },
    async ({ expect }) => {
      const options: ArtifactDownloadOptions = {
        artifactName: "electron",
        platformName: electronPlatform,
        arch: electronArch,
        version: ELECTRON_VERSION,
      };

      const result = await downloadElectronArtifact(options);

      expect(typeof result).toBe("string");
      const stat = await fs.stat(result);
      expect(stat.isDirectory()).toBe(true);

      const entries = await fs.readdir(result);
      expect(entries.length).toBeGreaterThan(0);

      // electron distribution always ships a version file
      expect(entries).toContain("version");
    },
  );
});

// ─── Proxy integration ────────────────────────────────────────────────────────

async function startRecordingProxy() {
  const connectTargets: string[] = [];
  const server = http.createServer();
  server.on("connect", (req, socket) => {
    connectTargets.push(req.url ?? "");
    socket.write("HTTP/1.1 503 Proxy Refused\r\n\r\n");
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  return { port, connectTargets, close };
}

describe("proxy integration", () => {
  test(
    "routes download requests through HTTPS_PROXY when set",
    { timeout: 15_000 },
    async ({ expect, tmpDir }) => {
      const proxy = await startRecordingProxy();
      const freshCache = await tmpDir.createTempDir();
      vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${proxy.port}`);
      vi.stubEnv("ELECTRON_BUILDER_CACHE", freshCache);

      // The production code calls get.initializeProxy() only once per process, and earlier download
      // tests in this file already tripped that guard while HTTPS_PROXY was unset — so undici's global
      // dispatcher snapshotted an empty proxy config. EnvHttpProxyAgent reads the env at construction
      // time, so re-initialize now that HTTPS_PROXY is set to wire the dispatcher through our proxy.
      reinitializeProxy();

      try {
        await expect(
          downloadBuilderToolset({
            releaseName: APPIMAGE_RELEASE,
            filenameWithExt: APPIMAGE_FILE,
            checksums: { [APPIMAGE_FILE]: APPIMAGE_SHA256 },
          }),
        ).rejects.toThrow(); // proxy refuses tunnel — download fails, that's expected
      } finally {
        vi.unstubAllEnvs();
        // Reset the global dispatcher so the dead proxy does not leak into any later download.
        reinitializeProxy();
        await proxy.close();
        await fs.rm(freshCache, { recursive: true, force: true });
      }

      // Core assertion: got sent CONNECT to our proxy, proving the agent is wired through
      expect(
        proxy.connectTargets.some((t) => {
          try {
            return (
              new URL(`http://${t}`).hostname.toLowerCase() === "github.com"
            );
          } catch {
            return false;
          }
        }),
      ).toBe(true);
    },
  );
});

// ─── download (certificate import) ───────────────────────────────────────────

// download() fetches an https CSC_LINK, whose pre-signed query or user info is a credential
describe("download without a checksum", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.for([
    [
      "a pre-signed query",
      "",
      "/certificate.p12",
      "?X-Amz-Signature=SIGNATURE_SECRET",
      "HTTP status 404",
    ],
    [
      "a redirect to a pre-signed query",
      "",
      "/redirect",
      "",
      "HTTP status 404",
    ],
    ["user info", "user:PASSWORD_SECRET@", "/certificate.p12", "", "TypeError"],
  ])(
    "fails without naming the url with %s",
    async ([, userInfo, urlPath, query, reason], { expect, tmpDir }) => {
      vi.stubEnv(
        "ELECTRON_BUILDER_CACHE",
        await tmpDir.getTempDir({ prefix: "cache" }),
      );
      const server = http.createServer((request, response) => {
        if (request.url === "/redirect") {
          response
            .writeHead(302, {
              location: "/certificate.p12?X-Amz-Signature=REDIRECT_SECRET",
            })
            .end();
        } else {
          response.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = server.address() as net.AddressInfo;
      let error: any;
      try {
        error = await download(
          `http://${userInfo}127.0.0.1:${port}${urlPath}${query}`,
          await tmpDir.getTempFile({ suffix: ".p12" }),
          null,
        ).then(
          () => null,
          (e: unknown) => e,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      // @electron/get's error names the requested or redirected url with its query, and fetch's error the url with its user info
      expect(error?.message).toBe(
        `cannot download http://127.0.0.1:${port}${urlPath}: ${reason}`,
      );
      expect(error.stack).not.toMatch(/SECRET/);
      expect(error.cause).toBeUndefined();
    },
  );
});

// ─── importCertificate ────────────────────────────────────────────────────────

describe("importCertificate", () => {
  test("rejects an https link with user info without showing it", async ({
    expect,
    tmpDir,
  }) => {
    const error = await importCertificate(
      "https://user:PASSWORD_SECRET@127.0.0.1/certificate.p12",
      tmpDir,
      process.cwd(),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InvalidConfigurationError);
    const { message, stack } = error as InvalidConfigurationError;
    expect(message).toMatch(
      /^A certificate link \(cscLink, cscInstallerLink, CSC_LINK, WIN_CSC_LINK or CSC_INSTALLER_LINK\) is an https URL with user info/,
    );
    expect(
      message.endsWith(
        "https://www.electron.build/docs/migration/v27-build-changes#certificate-links-with-user-info-are-rejected",
      ),
    ).toBe(true);
    expect(stack).not.toMatch(/SECRET/);
    const doc = await fs.readFile(
      path.join(
        import.meta.dirname,
        "../../website/docs/migration/v27-build-changes.md",
      ),
      "utf8",
    );
    expect(doc).toContain("{#certificate-links-with-user-info-are-rejected}");
  });

  test("rejects an https link that is not a valid URL without showing it", async ({
    expect,
    tmpDir,
  }) => {
    // the TypeError of new URL holds the whole link in its input property
    const error = (await importCertificate(
      "https://user:SECRET@exa mple.com/certificate.p12?X-Amz-Signature=SECRET",
      tmpDir,
      process.cwd(),
    ).then(
      () => null,
      (e: unknown) => e,
    )) as InvalidConfigurationError;
    expect(error).toBeInstanceOf(InvalidConfigurationError);
    expect(error.message).toBe(
      "A certificate link (cscLink, cscInstallerLink, CSC_LINK, WIN_CSC_LINK or CSC_INSTALLER_LINK) is an https link that is not a valid URL (the link is not shown)",
    );
    expect(error.stack).not.toMatch(/SECRET/);
    expect(inspect(error)).not.toMatch(/SECRET/);
    for (const key of Reflect.ownKeys(error)) {
      expect(inspect(Reflect.get(error, key)), String(key)).not.toMatch(
        /SECRET/,
      );
    }
  });

  // only a lowercase https:// link is downloaded: any other link is read as a path, and an error for it shows only the reason
  test.for([
    [
      "an http link with user info",
      "http://user:PASSWORD_SECRET@127.0.0.1/certificate.p12",
    ],
    [
      "an uppercase HTTPS link with user info",
      "HTTPS://user:PASSWORD_SECRET@127.0.0.1/certificate.p12",
    ],
    [
      "an http link with a pre-signed query",
      "http://127.0.0.1/certificate.p12?X-Amz-Signature=SIGNATURE_SECRET",
    ],
    ["a path with an @", "relative/user:PASSWORD_SECRET@certificate.p12"],
    [
      "a truncated base64 value",
      "MIIKPAIBAzCCCfYGCSqGSIb3DQEHAaCCCecEggnjMIIJ3zCCBg/SECRET+ABC",
    ],
    ["a missing path", "missing-SECRET.p12"],
  ])(
    "does not show %s that is not a file",
    async ([, cscLink], { expect, tmpDir }) => {
      const error = (await importCertificate(
        cscLink,
        tmpDir,
        await tmpDir.getTempDir({ prefix: "csc" }),
      ).then(
        () => null,
        (e: unknown) => e,
      )) as InvalidConfigurationError;
      expect(error).toBeInstanceOf(InvalidConfigurationError);
      // ENOENT, or another code where the link is not a valid path (Windows)
      expect(error.message).toMatch(
        /^A certificate link \(cscLink, cscInstallerLink, CSC_LINK, WIN_CSC_LINK or CSC_INSTALLER_LINK\) is not an https:\/\/ link, a base64 value or a path to a file \(E[A-Z]+; the link is not shown\)$/,
      );
      expect(error.stack).not.toMatch(/SECRET/);
    },
  );

  // a path segment over 255 bytes makes stat throw ENAMETOOLONG (on Windows another code), and that error names the path
  test("does not show an http link with a long pre-signed query when stat fails", async ({
    expect,
    tmpDir,
  }) => {
    const cscLink = `http://127.0.0.1/certificate.p12?X-Amz-Credential=${"A".repeat(300)}&X-Amz-Signature=SIGNATURE_SECRET`;
    const error = (await importCertificate(
      cscLink,
      tmpDir,
      await tmpDir.getTempDir({ prefix: "csc" }),
    ).then(
      () => null,
      (e: unknown) => e,
    )) as InvalidConfigurationError;
    expect(error).toBeInstanceOf(InvalidConfigurationError);
    expect(error.message).toMatch(
      /^A certificate link \(cscLink, cscInstallerLink, CSC_LINK, WIN_CSC_LINK or CSC_INSTALLER_LINK\) is not an https:\/\/ link, a base64 value or a path to a file \(E[A-Z]+; the link is not shown\)$/,
    );
    expect(error.stack).not.toMatch(/SECRET/);
  });

  test("does not show a certificate path or file:// link that is not a file", async ({
    expect,
    tmpDir,
  }) => {
    const dir = await tmpDir.getTempDir({ prefix: "csc" });
    await fs.mkdir(dir, { recursive: true });
    const failure = (cscLink: string) =>
      importCertificate(cscLink, tmpDir, dir).then(
        () => null,
        (e: unknown) => (e as Error).message,
      );
    const message = (reason: string) =>
      `A certificate link (cscLink, cscInstallerLink, CSC_LINK, WIN_CSC_LINK or CSC_INSTALLER_LINK) is not an https:// link, a base64 value or a path to a file (${reason}; the link is not shown)`;
    expect(await failure(`file://${path.join(dir, "missing.p12")}`)).toBe(
      message("ENOENT"),
    );
    expect(await failure(dir)).toBe(message("not a file"));
  });

  test("returns a certificate path, also one with an @", async ({
    expect,
    tmpDir,
  }) => {
    const dir = await tmpDir.getTempDir({ prefix: "csc" });
    await fs.mkdir(path.join(dir, "user@host"), { recursive: true });
    const file = path.join(dir, "user@host", "certificate.p12");
    await fs.writeFile(file, "certificate");
    expect(
      await importCertificate("user@host/certificate.p12", tmpDir, dir),
    ).toBe(file);
    expect(await importCertificate(`file://${file}`, tmpDir, dir)).toBe(file);
  });
});
