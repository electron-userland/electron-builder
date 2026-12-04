import { Packager, PublishManager } from "app-builder-lib"
import { Arch } from "builder-util"
import { spawnSync } from "child_process"
import * as fsp from "fs/promises"
import { createRequire } from "module"
import * as path from "path"
import { TmpDir } from "temp-file"
import { afterEach, describe, vi } from "vitest"
import { createUploadTasks, publish, publishArtifactsWithOptions } from "../../packages/electron-builder/src/publish"

test("deduplicates publish tasks by file and architecture", ({ expect }) => {
  const tasks = createUploadTasks([
    { file: "/tmp/app.zip", arch: "x64" },
    { file: "/tmp/app.zip", arch: "x64" },
    { file: "/tmp/app.zip", arch: "arm64" },
  ])

  expect(tasks).toHaveLength(2)
  expect(tasks.map(task => task.arch)).toEqual([Arch.x64, Arch.arm64])
})

// publish -f loads the configuration once: the Packager used to merge the loaded configuration into the same file again, so a `publish`
// list failed validation (JSON, YAML) or contained itself (a JS config: "Converting circular structure to JSON")
describe("publish -f with a publish list in the configuration", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const publish = [{ provider: "generic", url: "https://example.com/updates" }]
  for (const { title, file, content, configurationFilePath } of [
    { title: "electron-builder.json, found by default", file: "electron-builder.json", content: JSON.stringify({ publish }), configurationFilePath: undefined },
    {
      title: "electron-builder.cjs, found by default",
      file: "electron-builder.cjs",
      content: `module.exports = { publish: ${JSON.stringify(publish)} }`,
      configurationFilePath: undefined,
    },
    {
      title: "a JS config given with -c",
      file: "release.config.cjs",
      content: `module.exports = { publish: ${JSON.stringify(publish)} }`,
      configurationFilePath: "release.config.cjs",
    },
  ]) {
    test(title, async ({ expect, tmpDir }) => {
      const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
      await fsp.mkdir(projectDir, { recursive: true })
      await fsp.writeFile(path.join(projectDir, "package.json"), JSON.stringify({ name: "publish-test", version: "1.0.0", description: "test", author: "test" }))
      await fsp.writeFile(path.join(projectDir, file), content)
      const upload = path.join(projectDir, "notes.txt")
      await fsp.writeFile(upload, "release notes")
      vi.spyOn(process, "cwd").mockReturnValue(projectDir)
      const scheduleUpload = vi.spyOn(PublishManager.prototype, "scheduleUpload").mockResolvedValue(undefined)

      const result = await publishArtifactsWithOptions([{ file: upload, arch: null }], undefined, configurationFilePath)

      expect(result).toHaveLength(1)
      expect(scheduleUpload.mock.calls.map(([publishConfiguration]) => publishConfiguration)).toEqual([expect.objectContaining(publish[0])])
    })
  }
})

describe("publish -f configuration", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function publishInProject(
    projectDir: string,
    files: Record<string, string>,
    configurationFilePath: string | undefined,
    publishConfiguration?: Parameters<typeof publishArtifactsWithOptions>[3]
  ) {
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, "package.json"), JSON.stringify({ name: "publish-test", version: "1.0.0", description: "test", author: "test" }))
    for (const [file, content] of Object.entries(files)) {
      await fsp.mkdir(path.dirname(path.join(projectDir, file)), { recursive: true })
      await fsp.writeFile(path.join(projectDir, file), content)
    }
    const upload = path.join(projectDir, "notes.txt")
    await fsp.writeFile(upload, "release notes")
    vi.spyOn(process, "cwd").mockReturnValue(projectDir)
    const scheduleUpload = vi.spyOn(PublishManager.prototype, "scheduleUpload").mockResolvedValue(undefined)
    await publishArtifactsWithOptions([{ file: upload, arch: null }], undefined, configurationFilePath, publishConfiguration)
    return scheduleUpload.mock.calls.map(([config]) => config)
  }

  // the Packager read a dot-free -c path in `extends` as a parent of the default configuration, which then overrode it
  test("a -c path without a dot is the configuration, not a parent of the default one", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
    const configs = await publishInProject(
      projectDir,
      {
        "electron-builder.json": JSON.stringify({ publish: [{ provider: "generic", url: "https://example.com/default" }] }),
        "ci/ebconfig": "publish:\n  - provider: generic\n    url: https://example.com/ci\n",
      },
      "ci/ebconfig"
    )
    expect(configs).toEqual([expect.objectContaining({ provider: "generic", url: "https://example.com/ci" })])
  })

  test("a publishConfiguration override is merged into the configuration's publish list", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
    const configs = await publishInProject(
      projectDir,
      { "electron-builder.json": JSON.stringify({ publish: [{ provider: "generic", url: "https://example.com/updates" }] }) },
      undefined,
      { provider: "generic", url: "https://example.com/override", channel: "beta" }
    )
    expect(configs).toEqual([expect.objectContaining({ provider: "generic", url: "https://example.com/override", channel: "beta" })])
  })
})

// `electron-builder publish` exited with code 0 when publishing failed, so a CI step passed although publishing had failed. publish() and
// publishArtifactsWithOptions() still resolve null, so that a library call leaves the exit code of its host process alone
describe("publish exit code", () => {
  const CLI_JS = path.resolve(__dirname, "../../packages/electron-builder/cli.js")
  // a custom provider without its build/electron-publisher-custom.js cannot be resolved; a generic one uploads nothing
  const failingPublish = { provider: "custom" }
  const succeedingPublish = { provider: "generic", url: "https://example.com/updates" }
  const savedExitCode = process.exitCode

  afterEach(() => {
    process.exitCode = savedExitCode
    vi.restoreAllMocks()
  })

  async function createProject(tmpDir: TmpDir, publish: Record<string, string>) {
    const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, "package.json"), JSON.stringify({ name: "publish-test", version: "1.0.0", description: "test", author: "test" }))
    await fsp.writeFile(path.join(projectDir, "electron-builder.json"), JSON.stringify({ publish: [publish] }))
    await fsp.writeFile(path.join(projectDir, "notes.txt"), "release notes")
    return projectDir
  }

  // the compiled CLI, as a CI step runs it; NO_UPDATE_NOTIFIER skips its npm registry query
  function runPublishCommand(projectDir: string) {
    return spawnSync(process.execPath, [CLI_JS, "publish", "-f", "notes.txt"], { cwd: projectDir, encoding: "utf8", env: { ...process.env, NO_UPDATE_NOTIFIER: "1" } })
  }

  test("electron-builder publish exits with code 1 when publishing fails", async ({ expect, tmpDir }) => {
    const result = runPublishCommand(await createProject(tmpDir, failingPublish))
    expect(result.status, result.stdout + result.stderr).toBe(1)
  })

  // temp-file registers async-exit-hook with its first temp file, and async-exit-hook calls process.exit(0) on beforeExit, which resets the
  // exit code (#2940). Here the JS configuration registers it, as code in the CLI's process does when it creates a temp file
  test("electron-builder publish exits with code 1 when publishing fails, also when async-exit-hook calls process.exit(0)", async ({ expect, tmpDir }) => {
    const projectDir = await createProject(tmpDir, failingPublish)
    const asyncExitHook = createRequire(require.resolve("temp-file")).resolve("async-exit-hook")
    // electron-builder.json would be found before electron-builder.cjs
    await fsp.rm(path.join(projectDir, "electron-builder.json"))
    await fsp.writeFile(
      path.join(projectDir, "electron-builder.cjs"),
      `require(${JSON.stringify(asyncExitHook)})(() => {})\nmodule.exports = ${JSON.stringify({ publish: [failingPublish] })}\n`
    )
    const result = runPublishCommand(projectDir)
    expect(result.status, result.stdout + result.stderr).toBe(1)
  })

  test("electron-builder publish exits with code 0 when publishing succeeds", async ({ expect, tmpDir }) => {
    const result = runPublishCommand(await createProject(tmpDir, succeedingPublish))
    expect(result.status, result.stdout + result.stderr).toBe(0)
  })

  test("publish() and publishArtifactsWithOptions() resolve null when publishing fails and leave the exit code alone", async ({ expect, tmpDir }) => {
    const projectDir = await createProject(tmpDir, failingPublish)
    const upload = path.join(projectDir, "notes.txt")
    vi.spyOn(process, "cwd").mockReturnValue(projectDir)
    process.exitCode = undefined

    expect(await publishArtifactsWithOptions([{ file: upload, arch: null }])).toBeNull()
    expect(await publish({ files: [upload], version: undefined, configurationFilePath: undefined, policy: "always" })).toBeNull()
    expect(process.exitCode).toBeUndefined()
  })
})

// publish -f loaded a custom publisher with the module type of the Packager's AppInfo, which only a build sets: it failed with "Cannot read
// properties of null (reading 'type')" and uploaded nothing, not even to the other entries of a publish list
describe("publish -f with a custom publisher", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  // a project whose custom publisher appends what `record` evaluates to in upload() to build/uploads.txt, one JSON line per upload
  async function writeCustomPublisherProject(projectDir: string, publish: unknown, record: string) {
    await fsp.mkdir(path.join(projectDir, "build"), { recursive: true })
    await fsp.writeFile(path.join(projectDir, "package.json"), JSON.stringify({ name: "publish-test", version: "1.0.0", description: "test", author: "test" }))
    await fsp.writeFile(path.join(projectDir, "electron-builder.json"), JSON.stringify({ publish }))
    await fsp.writeFile(
      path.join(projectDir, "build", "electron-publisher-custom.cjs"),
      `const fs = require("fs")
const path = require("path")
module.exports = class CustomPublisher {
  constructor(context, info) {
    this.context = context
    this.info = info
  }
  async upload(task) {
    fs.appendFileSync(path.join(__dirname, "uploads.txt"), JSON.stringify(${record}) + "\\n")
  }
}
`
    )
  }

  async function publishWithCustomPublisher(projectDir: string, publish: unknown, record: string) {
    await writeCustomPublisherProject(projectDir, publish, record)
    const file = path.join(projectDir, "notes.txt")
    await fsp.writeFile(file, "release notes")
    vi.spyOn(process, "cwd").mockReturnValue(projectDir)
    const result = await publishArtifactsWithOptions([{ file, arch: null }])
    return { file, result }
  }

  async function readUploads(projectDir: string) {
    const lines = await fsp.readFile(path.join(projectDir, "build", "uploads.txt"), "utf8")
    return lines
      .split("\n")
      .filter(it => it.length > 0)
      .map(it => JSON.parse(it))
  }

  for (const { title, publish } of [
    { title: "a custom provider uploads the file", publish: { provider: "custom" } },
    { title: "a custom provider in a publish list uploads the file", publish: [{ provider: "generic", url: "https://example.com/updates" }, { provider: "custom" }] },
  ]) {
    test(title, async ({ expect, tmpDir }) => {
      const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
      const { file, result } = await publishWithCustomPublisher(projectDir, publish, "task.file")
      expect(result).not.toBeNull()
      expect(await readUploads(projectDir)).toEqual([file])
    })
  }

  test("a custom publisher reads the app version from its context's packager", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
    const { file, result } = await publishWithCustomPublisher(projectDir, { provider: "custom" }, "{ file: task.file, version: this.context.packager.appInfo.version }")
    expect(result).not.toBeNull()
    expect(await readUploads(projectDir)).toEqual([{ file, version: "1.0.0" }])
  })

  // publish -f resolves the root `publish` without a platform: its macros expand with the AppInfo of the publish command, as in a build,
  // except `${os}`, which only a platform defines
  test("the macros of the root publish configuration are expanded", async ({ expect, tmpDir }) => {
    vi.stubEnv("RELEASE_DIR", "stable")
    const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
    const publish = { provider: "custom", path: "${productName}/${version}/${env.RELEASE_DIR}/${os}" }
    const { file, result } = await publishWithCustomPublisher(projectDir, publish, "{ file: task.file, path: this.info.path }")
    expect(result).not.toBeNull()
    expect(await readUploads(projectDir)).toEqual([{ file, path: "publish-test/1.0.0/stable/${os}" }])
  })

  // PublishManager is exported, and a Packager that has not built has no AppInfo (the publish command's had none either): resolving a
  // custom provider must not read it
  test("PublishManager resolves a custom provider with a Packager that has not built", async ({ expect, tmpDir }) => {
    const projectDir = await tmpDir.getTempDir({ prefix: "publish-cli" })
    await writeCustomPublisherProject(projectDir, { provider: "custom" }, "task.file")
    // as the publish command configures it: detecting the update channel reads the AppInfo too
    const packager = new Packager({ projectDir, config: { detectUpdateChannel: false } })
    await packager.validateConfig()
    expect(await new PublishManager(packager, {}).getGlobalPublishConfigurations()).toEqual([expect.objectContaining({ provider: "custom" })])
  })
})
