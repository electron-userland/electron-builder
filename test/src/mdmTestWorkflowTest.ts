import { TmpDir } from "builder-util"
import { spawn, spawnSync } from "child_process"
import { chmod, mkdir, readFile, writeFile } from "fs/promises"
import { load } from "js-yaml"
import * as path from "path"
import { packageInfo, writeProductArchive } from "./helpers/mdmFixtures"

// The scripts of the reusable MDM test workflow (.github/workflows/mdm-test.yml, .github/actions/mdm-test): every guard and check
// with a case that fails without it. The real installs (installer as root, msiexec and NSIS as SYSTEM) run only in
// .github/workflows/mdm-readiness.yml, on GitHub-hosted runners; here the macOS and Windows tools are stubs.

const repoRoot = path.join(__dirname, "..", "..")
const actionDir = path.join(repoRoot, ".github", "actions", "mdm-test")
const workflowFile = path.join(repoRoot, ".github", "workflows", "mdm-test.yml")

interface RunResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

function run(command: string, args: ReadonlyArray<string>, env: Record<string, string | undefined>, cwd?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // VITEST off: electron-builder prints no log lines under vitest
    const child = spawn(command, args, { cwd, env: { ...process.env, VITEST: undefined, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString()))
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString()))
    child.on("error", reject)
    child.on("close", code => resolve({ code, stdout, stderr }))
  })
}

/** A new, empty directory from the tmpDir fixture (getTempDir only names one). */
async function newDir(tmpDir: TmpDir, prefix: string): Promise<string> {
  const dir = await tmpDir.getTempDir({ prefix })
  await mkdir(dir, { recursive: true })
  return dir
}

type Result = [status: string, check: string, file: string, message: string]

async function readResults(file: string): Promise<Array<Result>> {
  const content = await readFile(file, "utf8").catch(() => "")
  return content
    .split(/\r?\n/)
    .filter(it => it.length > 0)
    .map(it => {
      const [status, check, name, message] = it.replace(/^\uFEFF/, "").split("\t")
      return [status, check, name, message]
    })
}

const bashTests = process.platform === "win32" ? describe.skip : describe

// ─── the plan job of mdm-test.yml: validates the inputs ─────────────────────────

bashTests("mdm-test.yml plan job", () => {
  async function plan(tmpDir: TmpDir, inputs: Record<string, string>) {
    const workflow = load(await readFile(workflowFile, "utf8")) as { jobs: { plan: { steps: Array<{ run: string }> } } }
    const script = workflow.jobs.plan.steps[0].run
    const dir = await newDir(tmpDir, "mdm-plan")
    const output = path.join(dir, "output")
    await writeFile(output, "")
    // a file that a glob in checks would expand to, as a file of the caller's repository could
    await writeFile(path.join(dir, "verify-linux"), "")
    const env = {
      CHECKS: "",
      EB_VERSION: "",
      PROJECT_DIR: ".",
      CONFIG: "",
      E2E_RUNNER: "",
      JAMF_URL: "",
      JAMF_PACKAGE_ID: "",
      JAMF_POLICY_TRIGGER: "",
      GITHUB_REPOSITORY: "someone/app",
      GITHUB_OUTPUT: output,
      ...inputs,
    }
    // as GitHub Actions runs a run: step
    const result = await run("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], env, dir)
    const outputs = Object.fromEntries(
      (await readFile(output, "utf8"))
        .split("\n")
        .filter(it => it.includes("="))
        .map(it => it.split("=", 2))
    )
    return { ...result, outputs }
  }

  test("selects the checks and no e2e tier", async ({ expect, tmpDir }) => {
    const result = await plan(tmpDir, { CHECKS: "verify-linux, install-pkg install-msi", EB_VERSION: "27.1.0", PROJECT_DIR: "app", CONFIG: "build/eb.yml" })
    expect(result.code).toBe(0)
    expect(result.outputs).toEqual({
      "verify-linux": "true",
      "verify-macos": "false",
      "verify-windows": "false",
      "install-pkg": "true",
      "install-msi": "true",
      "install-nsis": "false",
      "e2e-jamf": "false",
    })
  })

  test.for<[string, Record<string, string>, string]>([
    ["an unknown check", { CHECKS: "install-dmg" }, "Unknown check 'install-dmg'"],
    // without set -f, the glob would expand to the names of files in the working directory
    ["a glob instead of checks", { CHECKS: "verify-*" }, "Unknown check 'verify-*'"],
    ["no check", { CHECKS: " , " }, "checks names no check"],
    ["no electron-builder version for verify", { CHECKS: "verify-linux" }, "need electron-builder-version"],
    ["a version range", { CHECKS: "verify-linux", EB_VERSION: "^27.0.0" }, "need electron-builder-version"],
    ["an absolute project-dir", { CHECKS: "verify-linux", EB_VERSION: "27.1.0", PROJECT_DIR: "/etc" }, "project-dir is a directory in your repository"],
    ["a project-dir with ..", { CHECKS: "verify-linux", EB_VERSION: "27.1.0", PROJECT_DIR: "app/../.." }, "project-dir is a directory in your repository"],
    ["a project-dir with a drive letter", { CHECKS: "verify-windows", EB_VERSION: "27.1.0", PROJECT_DIR: "C:/app" }, "project-dir is a directory in your repository"],
    ["a project-dir with backslashes", { CHECKS: "verify-windows", EB_VERSION: "27.1.0", PROJECT_DIR: "..\\app" }, "project-dir is a directory in your repository"],
    ["an absolute config", { CHECKS: "verify-linux", EB_VERSION: "27.1.0", CONFIG: "/etc/eb.yml" }, "config is a file in project-dir"],
    ["a config with ..", { CHECKS: "verify-linux", EB_VERSION: "27.1.0", CONFIG: "../secret.yml" }, "config is a file in project-dir"],
    [
      "the e2e tier in the electron-builder repository",
      {
        CHECKS: "install-pkg",
        E2E_RUNNER: "mac",
        JAMF_URL: "https://jamf.example.com",
        JAMF_PACKAGE_ID: "1",
        JAMF_POLICY_TRIGGER: "t",
        GITHUB_REPOSITORY: "electron-userland/electron-builder",
      },
      "does not run in the electron-builder repository",
    ],
    ["a Jamf URL with a path", { E2E_RUNNER: "mac", JAMF_URL: "https://jamf.example.com/x", JAMF_PACKAGE_ID: "1", JAMF_POLICY_TRIGGER: "t" }, "needs jamf-url"],
    ["a plain http Jamf URL", { E2E_RUNNER: "mac", JAMF_URL: "http://jamf.example.com", JAMF_PACKAGE_ID: "1", JAMF_POLICY_TRIGGER: "t" }, "needs jamf-url"],
    ["a package ID that is not a number", { E2E_RUNNER: "mac", JAMF_URL: "https://jamf.example.com", JAMF_PACKAGE_ID: "1;", JAMF_POLICY_TRIGGER: "t" }, "needs jamf-package-id"],
    ["a trigger with a space", { E2E_RUNNER: "mac", JAMF_URL: "https://jamf.example.com", JAMF_PACKAGE_ID: "1", JAMF_POLICY_TRIGGER: "a b" }, "needs jamf-policy-trigger"],
  ])("refuses %s", async ([, inputs, error], { expect, tmpDir }) => {
    const result = await plan(tmpDir, inputs)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain(error)
    expect(result.outputs).toEqual({})
  })

  test("selects the e2e tier with valid Jamf inputs in another repository", async ({ expect, tmpDir }) => {
    const result = await plan(tmpDir, { E2E_RUNNER: "mac", JAMF_URL: "https://jamf.example.com:8443", JAMF_PACKAGE_ID: "42", JAMF_POLICY_TRIGGER: "mdm-test.install_1" })
    expect(result.code).toBe(0)
    expect(result.outputs["e2e-jamf"]).toBe("true")
  })
})

// ─── check-runner.sh ────────────────────────────────────────────────────────────

bashTests("check-runner.sh", () => {
  const checkRunner = (env: Record<string, string>) => run("bash", [path.join(actionDir, "check-runner.sh")], env)

  test.for([
    ["verify-linux", "Linux", "self-hosted"],
    ["verify-windows", "Windows", "github-hosted"],
    ["install-pkg", "macOS", "github-hosted"],
    ["install-nsis", "Windows", "github-hosted"],
    ["e2e-jamf", "macOS", "self-hosted"],
  ])("accepts %s on a %s %s runner", async ([check, os, environment], { expect }) => {
    expect((await checkRunner({ CHECK: check, RUNNER_OS: os, RUNNER_ENVIRONMENT: environment })).code).toBe(0)
  })

  test.for<[string, Record<string, string>, string]>([
    ["an install on the wrong OS", { CHECK: "install-msi", RUNNER_OS: "macOS", RUNNER_ENVIRONMENT: "github-hosted" }, "runs on a Windows runner"],
    ["verify on the wrong OS", { CHECK: "verify-macos", RUNNER_OS: "Linux", RUNNER_ENVIRONMENT: "github-hosted" }, "runs on a macOS runner"],
    ["an install on a self-hosted runner", { CHECK: "install-pkg", RUNNER_OS: "macOS", RUNNER_ENVIRONMENT: "self-hosted" }, "GitHub-hosted runners only"],
    ["an install on a runner of unknown kind", { CHECK: "install-msi", RUNNER_OS: "Windows", RUNNER_ENVIRONMENT: "" }, "GitHub-hosted runners only"],
    ["the e2e tier on a GitHub-hosted runner", { CHECK: "e2e-jamf", RUNNER_OS: "macOS", RUNNER_ENVIRONMENT: "github-hosted" }, "your own enrolled test machine"],
    ["an unknown check", { CHECK: "install-dmg", RUNNER_OS: "macOS", RUNNER_ENVIRONMENT: "github-hosted" }, "Unknown check"],
  ])("refuses %s", async ([, env, error], { expect }) => {
    const result = await checkRunner(env)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain(error)
  })
})

// ─── report.sh ──────────────────────────────────────────────────────────────────

bashTests("report.sh", () => {
  async function report(tmpDir: TmpDir, results: string | null, reportOnly: boolean) {
    const dir = await newDir(tmpDir, "mdm-report")
    const files = { RESULTS: path.join(dir, "results.tsv"), GITHUB_OUTPUT: path.join(dir, "output"), GITHUB_STEP_SUMMARY: path.join(dir, "summary") }
    if (results != null) {
      await writeFile(files.RESULTS, results)
    }
    const result = await run("bash", [path.join(actionDir, "report.sh")], { ...files, CHECK: "install-pkg", REPORT_ONLY: String(reportOnly) })
    return { ...result, output: await readFile(files.GITHUB_OUTPUT, "utf8"), summary: await readFile(files.GITHUB_STEP_SUMMARY, "utf8") }
  }

  const twoResults = "verified\tpkg installs as root\ta.pkg\tok\r\nfailed\tpkg receipt and Info.plist\ta.pkg\tbad | version\n"

  test("fails the job for a failed result, and writes the output and summary", async ({ expect, tmpDir }) => {
    const result = await report(tmpDir, twoResults, false)
    expect(result.code).toBe(1)
    expect(result.output).toMatch(/^results<<(mdm_results_\d+)\nverified: pkg installs as root: a\.pkg: ok\nfailed: pkg receipt and Info\.plist: a\.pkg: bad \| version\n\1\n$/)
    expect(result.summary).toContain("| failed | pkg receipt and Info.plist | a.pkg | bad \\| version |")
  })

  test("only reports a failed result with report-only", async ({ expect, tmpDir }) => {
    const result = await report(tmpDir, twoResults, true)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("1 of 2 results failed (report-only)")
  })

  test("escapes the annotation of a failed result", async ({ expect, tmpDir }) => {
    const result = await report(tmpDir, "failed\ta, b: c\t100%0A,x.pkg\tbad: version\n", false)
    expect(result.stdout).toContain("::error title=a%2C b%3A c::100%250A,x.pkg: bad: version\n")
  })

  test("fails the job when the check recorded nothing, also with report-only", async ({ expect, tmpDir }) => {
    const result = await report(tmpDir, null, true)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("recorded no result")
  })
})

// ─── verify.sh ──────────────────────────────────────────────────────────────────

bashTests("verify.sh", () => {
  async function verify(tmpDir: TmpDir, workspace: string, installers: string, env: Record<string, string> = {}) {
    const dir = await newDir(tmpDir, "mdm-verify")
    const results = path.join(dir, "results.tsv")
    const result = await run("bash", [path.join(actionDir, "verify.sh")], {
      CHECK: "verify-linux",
      INSTALLERS: installers,
      RESULTS: results,
      EB_VERSION: "workspace",
      PROJECT_DIR: installers,
      CONFIG: "",
      ALLOW_UNVERIFIED: "false",
      RUNNER_TEMP: dir,
      GITHUB_WORKSPACE: workspace,
      // colors on, as GitHub Actions can have them: verify.sh turns them off to read the log lines
      FORCE_COLOR: "1",
      ...env,
    })
    return { ...result, results: await readResults(results) }
  }

  async function projectWithPkgs(tmpDir: TmpDir, pkgs: Record<string, boolean>): Promise<string> {
    const dir = await newDir(tmpDir, "mdm-verify-project")
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "mdm-verify-test", version: "1.0.0", description: "test", author: "test" }))
    for (const [name, relocatable] of Object.entries(pkgs)) {
      await writeProductArchive(path.join(dir, name), packageInfo({ identifier: "com.example.mdm", relocatable: relocatable ? ["com.example.mdm"] : [] }))
    }
    return dir
  }

  test("records each check of the real verify --mdm, with its file and reason", async ({ expect, tmpDir }) => {
    const installers = await projectWithPkgs(tmpDir, { "good.pkg": false, "relocatable.pkg": true })
    const result = await verify(tmpDir, repoRoot, installers)
    const scope = result.results.filter(it => it[1] === "verify --mdm on linux / MDM install scope")
    expect(scope.map(it => [it[0], it[2]])).toEqual(
      expect.arrayContaining([
        ["verified", "good.pkg"],
        ["failed", "relocatable.pkg"],
      ])
    )
    expect(scope.find(it => it[2] === "relocatable.pkg")?.[3]).toMatch(/^verification failed: relocatable \("com\.example\.mdm"\)/)
    expect(scope.find(it => it[2] === "good.pkg")?.[3]).toContain("not relocatable")
    expect(result.results.at(-1)).toEqual(["failed", "verify --mdm on linux", "(exit code)", "the electron-builder of the checked-out repository exited with code 1"])
  })

  // on macOS, the signature checks run and fail for this unsigned pkg
  test.skipIf(process.platform === "darwin")("records a passing verify --mdm", async ({ expect, tmpDir }) => {
    const installers = await projectWithPkgs(tmpDir, { "good.pkg": false })
    // the signature checks of a pkg cannot run on Linux: warnings with --allow-unverified, not recorded
    const result = await verify(tmpDir, repoRoot, installers, { ALLOW_UNVERIFIED: "true" })
    expect(result.results.filter(it => it[0] !== "verified")).toEqual([])
    expect(result.results.at(-1)?.slice(0, 3)).toEqual(["verified", "verify --mdm on linux", "(exit code)"])
  })

  async function fakeWorkspace(tmpDir: TmpDir, output: string, exitCode: number): Promise<string> {
    const dir = await newDir(tmpDir, "mdm-verify-workspace")
    const cli = path.join(dir, "packages", "electron-builder", "cli.js")
    await mkdir(path.dirname(cli), { recursive: true })
    await writeFile(cli, `process.stdout.write(${JSON.stringify(output)}); process.exitCode = ${exitCode}\n`)
    return dir
  }

  test("records a crash with no failed check as a failure of its own", async ({ expect, tmpDir }) => {
    const workspace = await fakeWorkspace(tmpDir, "Error: Cannot find module 'app-builder-lib'\n", 1)
    const result = await verify(tmpDir, workspace, await newDir(tmpDir, "mdm-installers"))
    expect(result.results).toEqual([
      [
        "failed",
        "verify --mdm on linux",
        "(exit code)",
        "the electron-builder of the checked-out repository exited with code 1 and reported no failed check: see the log of this step",
      ],
    ])
  })

  test("records errors, and neither skipped checks nor checks that cannot run here with --allow-unverified", async ({ expect, tmpDir }) => {
    const log = [
      "  • skipped         check=MDM notarization file=mdm-installers/a.pkg reason=needs the macOS tools",
      "  • cannot be verified  check=MDM signature timestamp file=mdm-installers/a.exe reason=needs Windows",
      "  ⨯ cannot be verified  check=MDM upgrade code file=mdm-installers\\a.msi reason=needs Windows Installer",
      "  ⨯ verification failed  check=update manifest YAML file=mdm-installers/sub dir/latest.yml reason=not valid",
      '  • verified        check=MDM install scope file=mdm-installers/a.pkg result=not relocatable: installs to "/Applications"',
      "",
    ].join("\n")
    const result = await verify(tmpDir, await fakeWorkspace(tmpDir, log, 1), await newDir(tmpDir, "mdm-installers"), { CHECK: "verify-windows" })
    expect(result.results).toEqual([
      ["failed", "verify --mdm on windows / MDM upgrade code", "a.msi", "cannot be verified: needs Windows Installer"],
      ["failed", "verify --mdm on windows / update manifest YAML", "latest.yml", "verification failed: not valid"],
      ["verified", "verify --mdm on windows / MDM install scope", "a.pkg", 'not relocatable: installs to "/Applications"'],
      ["failed", "verify --mdm on windows", "(exit code)", "the electron-builder of the checked-out repository exited with code 1"],
    ])
  })

  test("passes --config inside the project and --allow-unverified", async ({ expect, tmpDir }) => {
    const workspace = await newDir(tmpDir, "mdm-verify-workspace")
    const cli = path.join(workspace, "packages", "electron-builder", "cli.js")
    await mkdir(path.dirname(cli), { recursive: true })
    await writeFile(cli, "console.log('args=' + JSON.stringify(process.argv.slice(2)))\n")
    const result = await verify(tmpDir, workspace, "/installers", { PROJECT_DIR: "/w/app", CONFIG: "build/eb.yml", ALLOW_UNVERIFIED: "true" })
    expect(result.stdout).toContain(`args=${JSON.stringify(["verify", "/installers", "--mdm", "--projectDir", "/w/app", "--config", "/w/app/build/eb.yml", "--allow-unverified"])}`)
  })
})

// ─── install-pkg.sh, with the macOS tools stubbed ───────────────────────────────

/** What the stubbed `installer` (or `jamf policy`) does for one pkg. */
interface PkgBehavior {
  /** The component packages in the pkg: what `pkgutil --expand` writes as PackageInfo. Null: the pkg cannot be expanded. */
  readonly components: Array<{ id: string; version: string }> | null
  readonly exitCode?: number
  /** The receipts the install writes; default: one per component, with its version, listing My.app. */
  readonly receipts?: Array<{ id: string; version: string; apps: Array<string> }>
  /** The Info.plist values of the installed My.app; null: the app is not installed at the receipt's location (it was relocated). */
  readonly infoPlist?: Record<string, string> | null
}

// one stub for pkgutil, plutil, xmllint and sudo (with installer and jamf behind it); its state is a JSON file
const stubSource = `
const fs = require("fs"), path = require("path")
const [tool, ...args] = process.argv.slice(2)
const stateFile = process.env.STUB_STATE
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"))
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))
const volume = process.env.STUB_VOLUME
fs.appendFileSync(process.env.STUB_CALLS, JSON.stringify([tool, ...args]) + "\\n")
const plist = values => '<?xml version="1.0"?><plist version="1.0"><dict>' + Object.entries(values).map(([k, v]) => "<key>" + k + "</key><string>" + v + "</string>").join("") + "</dict></plist>"
function install(pkg) {
  const behavior = state.pkgs[path.basename(pkg)]
  if (behavior.exitCode) { console.log("installer: The install failed."); process.exit(behavior.exitCode) }
  const receipts = behavior.receipts || behavior.components.map(it => ({ ...it, apps: ["My.app"] }))
  for (const receipt of receipts) {
    state.receipts[receipt.id] = receipt
    for (const app of receipt.apps) {
      if (behavior.infoPlist !== null) {
        const info = path.join(volume, "Applications", app, "Contents", "Info.plist")
        fs.mkdirSync(path.dirname(info), { recursive: true })
        fs.writeFileSync(info, plist(behavior.infoPlist || { CFBundleIdentifier: receipt.id, CFBundleShortVersionString: receipt.version, CFBundleVersion: receipt.version }))
      }
    }
  }
  save()
  console.log("installer: The install was successful.")
}
switch (tool) {
  case "pkgutil": {
    const [command, ...rest] = args
    if (command === "--expand") {
      const behavior = state.pkgs[path.basename(rest[0])]
      if (behavior == null || behavior.components == null) process.exit(1)
      behavior.components.forEach((it, i) => {
        fs.mkdirSync(path.join(rest[1], "c" + i + ".pkg"), { recursive: true })
        fs.writeFileSync(path.join(rest[1], "c" + i + ".pkg", "PackageInfo"), '<pkg-info identifier="' + it.id + '" version="' + it.version + '"/>')
      })
    } else if (command === "--pkg-info") {
      process.exit(state.receipts[rest[0]] ? 0 : 1)
    } else if (command === "--pkg-info-plist") {
      const receipt = state.receipts[rest[0]]
      if (!receipt) process.exit(1)
      console.log(plist({ "pkg-version": receipt.version, volume: volume + "/", "install-location": "Applications" }))
    } else if (command === "--only-dirs") {
      for (const app of state.receipts[rest[1]].apps) console.log(app + "\\n" + app + "/Contents")
    } else if (command === "--forget") {
      delete state.receipts[rest[0]]
      save()
    } else process.exit(2)
    break
  }
  case "plutil": {
    // plutil -extract <key> raw -o - <file|->
    const content = args[5] === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(args[5], "utf8")
    const match = new RegExp("<key>" + args[1].replace(/[.]/g, "\\\\.") + "</key><string>([^<]*)</string>").exec(content)
    if (!match) process.exit(1)
    console.log(match[1])
    break
  }
  case "xmllint": {
    // xmllint --xpath 'string(/pkg-info/@<attribute>)' <file>
    const attribute = /@([a-z-]+)/.exec(args[1])[1]
    const match = new RegExp(attribute + '="([^"]*)"').exec(fs.readFileSync(args[2], "utf8"))
    process.stdout.write(match ? match[1] : "")
    break
  }
  case "sudo": {
    let command = args[0] === "-n" ? args.slice(1) : args
    if (command[0] === "true") process.exit(state.sudo ? 0 : 1)
    if (command[0] === "env") install(command[command.indexOf("-pkg") + 1])
    else if (command[0] === "/usr/local/bin/jamf" && command[1] === "version") process.exit(state.sudo ? 0 : 1)
    else if (command[0] === "/usr/local/bin/jamf") install(Object.keys(state.pkgs)[0])
    else if (command[0] === "pkgutil" && command[1] === "--forget") { delete state.receipts[command[2]]; save() }
    else if (command[0] === "rm") fs.rmSync(command[command.length - 1], { recursive: true, force: true })
    else process.exit(3)
    break
  }
}
`

bashTests("install-pkg.sh", () => {
  async function installPkgs(tmpDir: TmpDir, pkgs: Record<string, PkgBehavior>, options: { mode?: string; sudo?: boolean } = {}) {
    const dir = await newDir(tmpDir, "mdm-install-pkg")
    const bin = path.join(dir, "bin")
    const installers = path.join(dir, "installers")
    const volume = path.join(dir, "volume")
    await mkdir(bin, { recursive: true })
    await mkdir(installers, { recursive: true })
    await mkdir(volume, { recursive: true })
    const stub = path.join(dir, "stub.js")
    await writeFile(stub, stubSource)
    for (const tool of ["pkgutil", "plutil", "xmllint", "sudo"]) {
      await writeFile(path.join(bin, tool), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(stub)} ${tool} "$@"\n`)
      await chmod(path.join(bin, tool), 0o755)
    }
    for (const name of Object.keys(pkgs)) {
      await writeFile(path.join(installers, name), "a pkg")
    }
    const files = { STUB_STATE: path.join(dir, "state.json"), STUB_CALLS: path.join(dir, "calls"), RESULTS: path.join(dir, "results.tsv") }
    await writeFile(files.STUB_STATE, JSON.stringify({ pkgs, receipts: {}, sudo: options.sudo ?? true }))
    await writeFile(files.STUB_CALLS, "")
    const result = await run("bash", [path.join(actionDir, "install-pkg.sh"), options.mode ?? "install"], {
      ...files,
      STUB_VOLUME: volume,
      INSTALLERS: installers,
      JAMF_POLICY_TRIGGER: "mdm-test",
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    })
    const state = JSON.parse(await readFile(files.STUB_STATE, "utf8"))
    const calls: Array<Array<string>> = (await readFile(files.STUB_CALLS, "utf8"))
      .split("\n")
      .filter(it => it.length > 0)
      .map(it => JSON.parse(it))
    const appInstalled = spawnSync("test", ["-e", path.join(volume, "Applications", "My.app")]).status === 0
    return { ...result, results: await readResults(files.RESULTS), receipts: state.receipts, calls, appInstalled }
  }

  const app = { components: [{ id: "com.example.app", version: "1.2.0" }] }
  const receiptCheck = "pkg receipt and Info.plist"

  test("installs as root with no user environment, verifies the receipt, and removes the app and the receipt", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "app.pkg": app })
    expect(result.code).toBe(0)
    expect(result.results).toEqual([
      ["verified", "pkg installs as root", "app.pkg", "installer -pkg ... -target / as root, with no user environment"],
      ["verified", receiptCheck, "app.pkg", "the receipt matches the installed app, and its versions are dot-separated integers"],
    ])
    const installerCall = result.calls.find(it => it[0] === "sudo" && it.includes("-pkg"))
    expect(installerCall?.slice(0, 5)).toEqual(["sudo", "-n", "env", "-i", "PATH=/usr/bin:/bin:/usr/sbin:/sbin"])
    expect(installerCall?.slice(5)).toEqual(["/usr/sbin/installer", "-verboseR", "-pkg", expect.stringMatching(/app\.pkg$/), "-target", "/"])
    expect(result.receipts).toEqual({})
    expect(result.appInstalled).toBe(false)
  })

  test("records a failed install and checks no receipt", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "app.pkg": { ...app, exitCode: 1 } })
    expect(result.results).toEqual([["failed", "pkg installs as root", "app.pkg", expect.stringContaining("exited with code 1: a script of the pkg may need a user session")]])
  })

  test("records a pkg that cannot be expanded", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "broken.pkg": { components: null } })
    expect(result.results).toEqual([["failed", "pkg installs as root", "broken.pkg", "pkgutil --expand cannot read its component packages"]])
  })

  test("installs each pkg on a clean machine: removes what an earlier install left", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "a.pkg": app, "b.pkg": { components: [{ id: "com.example.app", version: "1.3.0" }] } })
    expect(result.results.map(it => it[0])).toEqual(["verified", "verified", "verified", "verified"])
    expect(result.calls.filter(it => it[0] === "sudo" && it[2] === "pkgutil").length).toBe(2)
  })

  test.for<[string, PkgBehavior, string]>([
    ["no receipt", { ...app, receipts: [] }, "no receipt for com.example.app"],
    [
      "a receipt with another version",
      { ...app, receipts: [{ id: "com.example.app", version: "1.1.0", apps: ["My.app"] }] },
      "the receipt of com.example.app has version 1.1.0, not 1.2.0 of this pkg",
    ],
    [
      "an app with another bundle ID",
      { ...app, infoPlist: { CFBundleIdentifier: "com.example.other", CFBundleShortVersionString: "1.2.0", CFBundleVersion: "1.2.0" } },
      'My.app: CFBundleIdentifier "com.example.other" is not the receipt identifier com.example.app',
    ],
    [
      "an app with another short version",
      { ...app, infoPlist: { CFBundleIdentifier: "com.example.app", CFBundleShortVersionString: "1.2.1", CFBundleVersion: "1.2.1" } },
      'My.app: CFBundleShortVersionString "1.2.1" is not the receipt version 1.2.0',
    ],
    ["an app that is not at the install location", { ...app, infoPlist: null }, "My.app is not at the install location of the receipt"],
    ["a receipt with no app", { ...app, receipts: [{ id: "com.example.app", version: "1.2.0", apps: [] }] }, "no receipt lists an app bundle"],
  ])("fails the receipt check for %s", async ([, behavior, problem], { expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "app.pkg": behavior })
    expect(result.results[0][0]).toBe("verified")
    expect(result.results[1].slice(0, 3)).toEqual(["failed", receiptCheck, "app.pkg"])
    expect(result.results[1][3]).toContain(problem)
  })

  test("fails a prerelease CFBundleShortVersionString on its own", async ({ expect, tmpDir }) => {
    const behavior = {
      components: [{ id: "com.example.app", version: "1.2.0-beta.1" }],
      infoPlist: { CFBundleIdentifier: "com.example.app", CFBundleShortVersionString: "1.2.0-beta.1", CFBundleVersion: "120" },
    }
    const result = await installPkgs(tmpDir, { "app.pkg": behavior })
    expect(result.results[1]).toEqual([
      "failed",
      receiptCheck,
      "app.pkg",
      'My.app: CFBundleShortVersionString "1.2.0-beta.1" is not one to three dot-separated integers, which MDM version detection expects (set mac.bundleShortVersion)',
    ])
  })

  test("fails a prerelease CFBundleVersion on its own", async ({ expect, tmpDir }) => {
    const behavior = { ...app, infoPlist: { CFBundleIdentifier: "com.example.app", CFBundleShortVersionString: "1.2.0", CFBundleVersion: "1.2.0-beta.1" } }
    const result = await installPkgs(tmpDir, { "app.pkg": behavior })
    expect(result.results[1]).toEqual([
      "failed",
      receiptCheck,
      "app.pkg",
      'My.app: CFBundleVersion "1.2.0-beta.1" is not one to three dot-separated integers (set mac.bundleVersion or buildVersion)',
    ])
  })

  test("fails a version with four components", async ({ expect, tmpDir }) => {
    const behavior = {
      components: [{ id: "com.example.app", version: "1.2.3.4" }],
      infoPlist: { CFBundleIdentifier: "com.example.app", CFBundleShortVersionString: "1.2.3.4", CFBundleVersion: "1" },
    }
    const result = await installPkgs(tmpDir, { "app.pkg": behavior })
    expect(result.results[1][3]).toContain('CFBundleShortVersionString "1.2.3.4" is not one to three dot-separated integers')
  })

  test("records an artifact with no pkg", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, {})
    expect(result.results).toEqual([["failed", "pkg installs as root", "(artifact)", "no .pkg directly in the downloaded artifact"]])
  })

  test("needs passwordless sudo", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "app.pkg": app }, { sudo: false })
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("needs passwordless sudo")
    expect(result.results).toEqual([])
  })

  test("in jamf mode, asks sudo only for the commands the tier uses", async ({ expect, tmpDir }) => {
    const refused = await installPkgs(tmpDir, { "app.pkg": app }, { mode: "jamf", sudo: false })
    expect(refused.code).toBe(1)
    expect(refused.stdout).toContain("needs passwordless sudo")

    const result = await installPkgs(tmpDir, { "app.pkg": app }, { mode: "jamf" })
    expect(new Set(result.calls.filter(it => it[0] === "sudo").map(it => it[2]))).toEqual(new Set(["/usr/local/bin/jamf", "pkgutil", "rm"]))
  })

  test("deploys through the Jamf policy, and checks the receipt", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "app.pkg": app }, { mode: "jamf" })
    expect(result.calls).toContainEqual(["sudo", "-n", "/usr/local/bin/jamf", "policy", "-event", "mdm-test", "-verbose"])
    expect(result.results.map(it => it.slice(0, 2))).toEqual([
      ["verified", "pkg deploys through Jamf"],
      ["verified", receiptCheck],
    ])
  })

  test("refuses more than one pkg for the Jamf tier", async ({ expect, tmpDir }) => {
    const result = await installPkgs(tmpDir, { "a.pkg": app, "b.pkg": app }, { mode: "jamf" })
    expect(result.results).toEqual([["failed", "pkg deploys through Jamf", "(artifact)", "the Jamf tier deploys exactly one .pkg, and the artifact has 2"]])
    expect(result.calls.some(it => it.includes("/usr/local/bin/jamf"))).toBe(false)
  })
})

// ─── jamf-upload.sh, with curl and plutil stubbed ───────────────────────────────

bashTests("jamf-upload.sh", () => {
  async function upload(tmpDir: TmpDir, pkgs: Array<string>, env: Record<string, string> = {}) {
    const dir = await newDir(tmpDir, "mdm-jamf-upload")
    const bin = path.join(dir, "bin")
    const installers = path.join(dir, "installers")
    const calls = path.join(dir, "calls")
    await mkdir(bin)
    await mkdir(installers)
    await writeFile(calls, "")
    const stubs = { curl: `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`, plutil: "echo the-token" }
    for (const [tool, script] of Object.entries(stubs)) {
      await writeFile(path.join(bin, tool), `#!/bin/sh\n${script}\n`)
      await chmod(path.join(bin, tool), 0o755)
    }
    for (const name of pkgs) {
      await writeFile(path.join(installers, name), "a pkg")
    }
    const result = await run("bash", [path.join(actionDir, "jamf-upload.sh")], {
      INSTALLERS: installers,
      JAMF_URL: "https://jamf.example.com",
      JAMF_PACKAGE_ID: "42",
      JAMF_CLIENT_ID: "the-client-id",
      JAMF_CLIENT_SECRET: "the-client-secret",
      RUNNER_TEMP: dir,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      ...env,
    })
    return { ...result, installers, calls: (await readFile(calls, "utf8")).split("\n").filter(it => it.length > 0) }
  }

  test("uploads the pkg to the package record, with no credential on a command line", async ({ expect, tmpDir }) => {
    const result = await upload(tmpDir, ["My App-1.0.0.pkg"])
    expect(result.code).toBe(0)
    expect(result.calls.map(it => it.split(" ").at(-1))).toEqual([
      "https://jamf.example.com/api/oauth/token",
      "https://jamf.example.com/api/v1/packages/42/upload",
      "https://jamf.example.com/api/v1/auth/invalidate-token",
    ])
    expect(result.calls[1]).toContain(`--form file=@"${path.join(result.installers, "My App-1.0.0.pkg")}"`)
    expect(result.calls.join("\n")).not.toMatch(/the-client-id|the-client-secret|the-token/)
  })

  test.for<[string, Array<string>, Record<string, string>, string]>([
    ["no client ID", ["app.pkg"], { JAMF_CLIENT_ID: "" }, "needs the JAMF_CLIENT_ID and JAMF_CLIENT_SECRET secrets"],
    ["no client secret", ["app.pkg"], { JAMF_CLIENT_SECRET: "" }, "needs the JAMF_CLIENT_ID and JAMF_CLIENT_SECRET secrets"],
    ["no pkg", [], {}, "deploys exactly one .pkg, and the artifact has 0"],
    ["two pkgs", ["a.pkg", "b.pkg"], {}, "deploys exactly one .pkg, and the artifact has 2"],
    ["a file name with curl's form syntax", ["app;type=x.pkg"], {}, "characters other than letters"],
  ])("refuses %s, before any request", async ([, pkgs, env, error], { expect, tmpDir }) => {
    const result = await upload(tmpDir, pkgs, env)
    expect(result.code).toBe(1)
    expect(result.stdout).toContain(error)
    expect(result.calls).toEqual([])
  })
})

// ─── install-windows.ps1, dot-sourced, with the Windows-only functions replaced ──

function findPwsh(): string | null {
  return spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0 ? "pwsh" : null
}
const pwsh = findPwsh()

describe.skipIf(pwsh == null)("install-windows.ps1", () => {
  async function powershell(tmpDir: TmpDir, script: string) {
    const dir = await newDir(tmpDir, "mdm-install-windows")
    const results = path.join(dir, "results.tsv")
    const file = path.join(dir, "test.ps1")
    const prelude = [
      "$ErrorActionPreference = 'Stop'",
      "$env:SystemRoot = 'C:\\Windows'",
      `. '${path.join(actionDir, "install-windows.ps1").replace(/'/g, "''")}'`,
      "$msiexecRetryDelaySeconds = 0",
      "$script:calls = [System.Collections.Generic.List[string]]::new()",
    ].join("\n")
    await writeFile(file, `${prelude}\n${script}\n`)
    const result = await run(pwsh ?? "pwsh", ["-NoProfile", "-NonInteractive", "-File", file], { RESULTS: results })
    return { ...result, results: await readResults(results) }
  }

  test("quotes the arguments of a command line as msiexec splits them", async ({ expect, tmpDir }) => {
    const result = await powershell(
      tmpDir,
      ["Write-Output (Join-CommandLine @('/i', 'C:\\a b\\x.msi', '/q'))", "Write-Output (Join-CommandLine @('a\"b', ''))", "Write-Output (Join-CommandLine @('C:\\a b\\'))"].join(
        "\n"
      )
    )
    expect(result.stderr).toBe("")
    expect(result.stdout.split(/\r?\n/).slice(0, 3)).toEqual(['/i "C:\\a b\\x.msi" /q', '"a\\"b" ""', '"C:\\a b\\\\"'])
  })

  test("splits an uninstall command line into the file and its arguments", async ({ expect, tmpDir }) => {
    const result = await powershell(
      tmpDir,
      ["(Split-CommandLine '\"C:\\Program Files\\App\\Uninstall App.exe\" /allusers') -join '|'", "(Split-CommandLine 'C:\\App\\u.exe /S') -join '|'"].join("\n")
    )
    expect(result.stdout.split(/\r?\n/).slice(0, 2)).toEqual(["C:\\Program Files\\App\\Uninstall App.exe|/allusers", "C:\\App\\u.exe|/S"])
  })

  test("runs msiexec again while another installation is in progress (1618), up to 12 times", async ({ expect, tmpDir }) => {
    const result = await powershell(
      tmpDir,
      [
        "$script:codes = [System.Collections.Generic.Queue[long]]::new([long[]]@(1618, 1618, 0))",
        "function Invoke-AsSystem([string]$File, [string[]]$Arguments) { $script:calls.Add($File); return $script:codes.Dequeue() }",
        "Write-Output \"first: $(Invoke-MsiexecAsSystem @('/i', 'x.msi', '/q')) after $($script:calls.Count)\"",
        "$script:calls.Clear()",
        "function Invoke-AsSystem([string]$File, [string[]]$Arguments) { $script:calls.Add($File); return 1618 }",
        "Write-Output \"busy: $(Invoke-MsiexecAsSystem @('/i', 'x.msi', '/q')) after $($script:calls.Count)\"",
        'Write-Output "timeout: $(Format-ExitCode $timedOut)"',
      ].join("\n")
    )
    expect(result.stdout).toContain("first: 0 after 3")
    expect(result.stdout).toContain("busy: 1618 after 12")
    expect(result.stdout).toContain("timeout: did not end within 600 s")
  })

  function msiScript(options: { install: number; productCode?: string; state?: number; assignment?: string }) {
    const productCode = options.productCode == null ? "throw 'not an MSI'" : `'${options.productCode}'`
    return [
      `function Get-MsiProperty([string]$File, [string]$Property) { ${productCode} }`,
      `function Invoke-MsiexecAsSystem([string[]]$Arguments) { $script:calls.Add($Arguments -join ' '); if ($Arguments[0] -eq '/i') { return ${options.install} } else { return 0 } }`,
      `function Get-MsiProductScope([string]$ProductCode) { return @{ State = ${options.state ?? 5}; Assignment = '${options.assignment ?? "1"}' } }`,
      "Test-MsiInstaller 'C:\\i\\app.msi' 'app.msi'",
      "Write-Output \"calls: $($script:calls -join '; ')\"",
    ].join("\n")
  }

  test("verifies an MSI installed for the machine, and uninstalls it", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, msiScript({ install: 3010, productCode: "{P}" }))
    expect(result.results).toEqual([
      ["verified", "msi installs as SYSTEM", "app.msi", "msiexec /i <file> /q exited with code 3010 as SYSTEM"],
      ["verified", "msi per-machine", "app.msi", "installed for the machine ({P})"],
    ])
    expect(result.stdout).toContain("calls: /i C:\\i\\app.msi /q; /x {P} /q")
  })

  test("fails an MSI installed per user, and uninstalls it", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, msiScript({ install: 0, productCode: "{P}", assignment: "0" }))
    expect(result.results[1].slice(0, 3)).toEqual(["failed", "msi per-machine", "app.msi"])
    expect(result.results[1][3]).toContain("not installed for the machine (ProductState 5, AssignmentType 0)")
    expect(result.stdout).toContain("/x {P} /q")
  })

  test("fails an MSI that is not installed after msiexec succeeded", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, msiScript({ install: 0, productCode: "{P}", state: -1 }))
    expect(result.results[1][3]).toContain("not installed for the machine (ProductState -1, AssignmentType 1)")
  })

  test("fails a failed MSI install, and still uninstalls what it may have left", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, msiScript({ install: 1620, productCode: "{P}" }))
    expect(result.results).toEqual([["failed", "msi installs as SYSTEM", "app.msi", "msiexec /i <file> /q exited with code 1620 as SYSTEM"]])
    expect(result.stdout).toContain("calls: /i C:\\i\\app.msi /q; /x {P} /q")
  })

  test("installs an MSI whose ProductCode cannot be read, fails its scope check and goes on", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, `${msiScript({ install: 0 })}\nWrite-Output 'went on'`)
    expect(result.results).toEqual([
      ["verified", "msi installs as SYSTEM", "app.msi", "msiexec /i <file> /q exited with code 0 as SYSTEM"],
      ["failed", "msi per-machine", "app.msi", expect.stringContaining("cannot read the ProductCode")],
    ])
    // the whole line, so an extra argument fails; Windows PowerShell ends lines with CRLF
    expect(result.stdout).toMatch(/^calls: \/i C:\\i\\app\.msi \/q\r?$/m)
    expect(result.stdout).toContain("went on")
  })

  function nsisScript(options: { exitCode: string; newKeys: Array<string>; locations: Record<string, string> }) {
    const locations = Object.entries(options.locations)
      .map(([key, value]) => `'${key}' = '${value}'`)
      .join("; ")
    return [
      "$script:keyCalls = 0",
      `function Get-UninstallKeys { $script:keyCalls++; if ($script:keyCalls -eq 1) { @('HKEY_LOCAL_MACHINE\\old') } else { @('HKEY_LOCAL_MACHINE\\old') + @(${options.newKeys.map(it => `'${it}'`).join(", ")}) } }`,
      `$script:locations = @{ ${locations} }`,
      "function Get-RegistryValue([string]$Key, [string]$Name) { if ($Name -eq 'InstallLocation') { return $script:locations[$Key] } else { return $null } }",
      `function Invoke-AsSystem([string]$File, [string[]]$Arguments) { $script:calls.Add("$File $Arguments"); return ${options.exitCode} }`,
      'function Uninstall-NsisEntry([string]$Key) { $script:calls.Add("uninstall $Key") }',
      "Test-NsisInstaller 'C:\\i\\app.exe' 'app.exe'",
      "Write-Output \"calls: $($script:calls -join '; ')\"",
    ].join("\n")
  }

  const machineKey = "Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{App}"
  const systemUserKey = "Microsoft.PowerShell.Core\\Registry::HKEY_USERS\\S-1-5-18\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{App}"

  test("verifies an NSIS installer that registered for the machine, and uninstalls it", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, nsisScript({ exitCode: "0", newKeys: [machineKey], locations: { [machineKey]: "C:\\Program Files\\App" } }))
    expect(result.results).toEqual([
      ["verified", "nsis installs as SYSTEM", "app.exe", "<file> /S exited with code 0 as SYSTEM"],
      ["verified", "nsis per-machine", "app.exe", "installed for the machine: C:\\Program Files\\App"],
    ])
    expect(result.stdout).toContain(`calls: C:\\i\\app.exe /S; uninstall ${machineKey}`)
  })

  test("fails an NSIS installer that registered for SYSTEM only", async ({ expect, tmpDir }) => {
    const result = await powershell(
      tmpDir,
      nsisScript({ exitCode: "0", newKeys: [systemUserKey], locations: { [systemUserKey]: "C:\\Windows\\System32\\config\\systemprofile\\AppData\\Local\\Programs\\App" } })
    )
    expect(result.results[1].slice(0, 3)).toEqual(["failed", "nsis per-machine", "app.exe"])
    expect(result.results[1][3]).toMatch(/^installed per user, for SYSTEM: .*Set nsis.perMachine: true$/)
  })

  test("fails an NSIS installer whose machine entry points into the profile of SYSTEM", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, nsisScript({ exitCode: "0", newKeys: [machineKey], locations: { [machineKey]: "c:\\windows\\SysWOW64\\config\\systemprofile\\App" } }))
    expect(result.results[1].slice(0, 2)).toEqual(["failed", "nsis per-machine"])
  })

  test("fails an NSIS installer that registered nothing", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, nsisScript({ exitCode: "0", newKeys: [], locations: {} }))
    expect(result.results[1]).toEqual(["failed", "nsis per-machine", "app.exe", "no new Uninstall entry in HKEY_LOCAL_MACHINE or for SYSTEM. Set nsis.perMachine: true"])
  })

  test("fails an NSIS installer that did not end, and uninstalls what it registered", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, nsisScript({ exitCode: "$timedOut", newKeys: [machineKey], locations: {} }))
    expect(result.results).toEqual([["failed", "nsis installs as SYSTEM", "app.exe", "<file> /S did not end within 600 s as SYSTEM"]])
    expect(result.stdout).toContain(`uninstall ${machineKey}`)
  })

  test("runs the quiet uninstall command of an NSIS entry, or the uninstall command with /S", async ({ expect, tmpDir }) => {
    const result = await powershell(
      tmpDir,
      [
        "$script:values = @{ 'K1|QuietUninstallString' = '\"C:\\P\\Uninstall App.exe\" /currentuser'; 'K2|UninstallString' = '\"C:\\P\\Uninstall App.exe\" /allusers' }",
        'function Get-RegistryValue([string]$Key, [string]$Name) { return $script:values["$Key|$Name"] }',
        "function Invoke-AsSystem([string]$File, [string[]]$Arguments) { $script:calls.Add(\"$File|$($Arguments -join ',')\"); return 0 }",
        "function Test-Path { return $false }",
        "Uninstall-NsisEntry 'K1'",
        "Uninstall-NsisEntry 'K2'",
        "Write-Output \"calls: $($script:calls -join '; ')\"",
      ].join("\n")
    )
    expect(result.stdout).toContain("calls: C:\\P\\Uninstall App.exe|/currentuser,/S; C:\\P\\Uninstall App.exe|/allusers,/S")
  })

  test("refuses an unknown check", async ({ expect, tmpDir }) => {
    const result = await powershell(tmpDir, "try { Get-CheckKind 'install-dmg' } catch { Write-Output \"error: $_\" }")
    expect(result.stdout).toContain("error: Unknown check: install-dmg")
  })
})
