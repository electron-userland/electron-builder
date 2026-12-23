import type { ParallelsVmManager, VmManager } from "app-builder-lib/internal"
import { ChildProcess, execSync, spawn, StdioOptions } from "child_process"
import { createHash, randomUUID } from "crypto"
import * as fs from "fs"
import { createReadStream } from "fs"
import { outputFile, remove } from "fs-extra"
import * as http from "http"
import * as net from "net"
import os, { homedir } from "os"
import path from "path"
import { pipeline } from "stream"
import { retry } from "builder-util"

/**
 * Returns the macOS host's IP address on the Parallels virtual network.
 * The VM reaches the host via this address (not 127.0.0.1).
 */
/**
 * Converts a macOS path under the user home directory to its Parallels UNC form.
 * Files in `~/` are reachable via `\\Mac\Home\...` (always shared) without needing
 * "All Disks" sharing. Paths outside the home dir fall back to `\\Mac\Host\...`.
 */
export function toVmHomePath(macPath: string): string {
  const home = os.homedir()
  const rel = path.relative(home, macPath)
  if (!rel.startsWith("..")) {
    return "\\\\Mac\\Home\\" + rel.replace(/\//g, "\\")
  }
  return "\\\\Mac\\Host\\" + macPath.replace(/\//g, "\\")
}

export function getParallelsHostIP(): string | undefined {
  const interfaces = os.networkInterfaces()
  for (const [name, addrs] of Object.entries(interfaces)) {
    // Older Parallels uses prl* interfaces; newer versions use bridge* (e.g. bridge100)
    if (name.startsWith("prl") || name.startsWith("bridge")) {
      const addr = addrs?.find(a => a.family === "IPv4" && !a.internal)
      if (addr) return addr.address
    }
  }
  return undefined
}

/** A request the local server got, recorded without the value of any header (an `Authorization` header holds a secret). */
export interface ServedRequest {
  /** decoded, without the query: `/TestApp Setup.exe` */
  readonly pathname: string
  /** lowercase and sorted */
  readonly headerNames: ReadonlyArray<string>
  /** the status of the response, 0 when it closed before its head was written; final once {@link LocalServer.settled} resolves */
  status: number
  /** the response closed before the server wrote all of it: the client went away mid-body; final once {@link LocalServer.settled} resolves */
  aborted: boolean
}

/**
 * How the local server answers a request instead of with the file: `redirectTo`, a 302 redirect to that URL; `extraBytes`, the file
 * followed by that many more bytes, all of them in the `Content-Length` (a range request is served as without the route).
 */
export type ServedRoute = { readonly redirectTo: string } | { readonly extraBytes: number }

/** The route of a request by its {@link ServedRequest.pathname}, or nothing to serve the file. */
export type ServedRouter = (pathname: string) => ServedRoute | null | undefined

export interface LocalServer {
  readonly server: http.Server
  readonly port: number
  /** `http://<bindAddress>:<port>` */
  readonly url: string
  /** every request since the server started or since {@link clearRequests}, oldest first */
  readonly requests: ReadonlyArray<ServedRequest>
  clearRequests(): void
  /** answers the requests that `router` routes as it routes them, from the next request on; null serves the files again */
  setRouter(router: ServedRouter | null): void
  /** resolves once the response of every request in {@link requests} has closed */
  settled(): Promise<void>
}

/** `onRequest` receives the URL of every request (e.g. to assert which files an installer downloaded). */
export function createLocalServer(root: string, bindAddress = "127.0.0.1", onRequest?: (url: string) => void): Promise<LocalServer> {
  const requests: Array<ServedRequest> = []
  const responsesClosed: Array<Promise<void>> = []
  let router: ServedRouter | null = null
  const server = http.createServer((req, res) => {
    onRequest?.(req.url!)
    const requestPath = decodeURIComponent(new URL(req.url!, "http://localhost").pathname)
    const request: ServedRequest = { pathname: requestPath, headerNames: Object.keys(req.headers).sort(), status: 0, aborted: false }
    requests.push(request)
    // The body bytes handed to the socket, and the Content-Length the response declared (null when it declares none)
    let bodyBytes = 0
    let declaredBytes: number | null = null
    const write = res.write.bind(res) as (chunk: string | Uint8Array, ...rest: Array<any>) => boolean
    res.write = ((chunk: string | Uint8Array, ...rest: Array<any>) => {
      bodyBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length
      return write(chunk, ...rest)
    }) as typeof res.write
    responsesClosed.push(
      new Promise(resolve =>
        res.once("close", () => {
          request.status = res.headersSent ? res.statusCode : 0
          // Aborted only when the body was cut off. A client that has read the whole Content-Length closes the connection at once (as
          // `agent: false` clients do), which on a busy machine can come before the server ends the response (the file stream's EOF
          // read) or sees the last write finish, so neither writableEnded nor writableFinished alone says the body was complete.
          request.aborted = !res.writableEnded && (declaredBytes == null || bodyBytes < declaredBytes)
          resolve()
        })
      )
    )
    const pathname = requestPath.replace(/^\/+/, "")
    const filePath = path.resolve(root, pathname)
    if (!filePath.startsWith(path.resolve(root) + path.sep) && filePath !== path.resolve(root)) {
      res.writeHead(403)
      res.end()
      return
    }
    const route = router?.(requestPath)
    if (route != null && "redirectTo" in route) {
      res.writeHead(302, { Location: route.redirectTo, "Content-Length": 0 })
      res.end()
      return
    }
    fs.stat(filePath, (statErr, stat) => {
      if (statErr || !stat.isFile()) {
        res.writeHead(404)
        res.end("Not found")
        return
      }

      const size = stat.size
      res.setHeader("Accept-Ranges", "bytes")

      const rangeHeader = req.headers["range"]
      if (!rangeHeader) {
        const extraBytes = route != null && "extraBytes" in route ? route.extraBytes : 0
        declaredBytes = size + extraBytes
        res.writeHead(200, { "Content-Length": declaredBytes, "Content-Type": "application/octet-stream" })
        // pipeline, not pipe: the file is closed when the client goes away mid-body too (the request is recorded as aborted)
        pipeline(fileWithExtraBytes(filePath, extraBytes), res, () => undefined)
        return
      }

      const ranges = parseByteRanges(rangeHeader, size)
      if (!ranges || ranges.length === 0) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` })
        res.end()
        return
      }

      if (ranges.length === 1) {
        const [start, end] = ranges[0]
        declaredBytes = end - start + 1
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": declaredBytes,
          "Content-Type": "application/octet-stream",
        })
        fs.createReadStream(filePath, { start, end }).pipe(res)
        return
      }

      // Multi-range: DataSplitter expects the very first boundary without a leading \r\n
      const boundary = "gc0p4Jq0M2Yt08jU534c0p"
      res.writeHead(206, { "Content-Type": `multipart/byteranges; boundary=${boundary}` })

      let i = 0
      const writeNext = () => {
        if (i >= ranges.length) {
          res.end(`\r\n--${boundary}--\r\n`)
          return
        }
        const [start, end] = ranges[i]
        i++
        const prefix = i === 1 ? "" : "\r\n"
        res.write(`${prefix}--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes ${start}-${end}/${size}\r\n\r\n`)
        const stream = fs.createReadStream(filePath, { start, end })
        stream.once("error", () => {
          stream.destroy()
          res.destroy()
        })
        stream.once("end", writeNext)
        stream.pipe(res, { end: false })
      }
      writeNext()
    })
  })

  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, bindAddress, () => {
      const { port } = server.address() as net.AddressInfo
      resolve({
        server,
        port,
        url: `http://${bindAddress}:${port}`,
        requests,
        clearRequests: () => {
          requests.splice(0)
          responsesClosed.splice(0)
        },
        setRouter: value => {
          router = value
        },
        settled: async () => {
          await Promise.all(responsesClosed)
        },
      })
    })
  })
}

async function* fileWithExtraBytes(filePath: string, extraBytes: number): AsyncGenerator<Buffer> {
  yield* fs.createReadStream(filePath)
  if (extraBytes > 0) {
    yield Buffer.alloc(extraBytes)
  }
}

function parseByteRanges(header: string, size: number): Array<[number, number]> | null {
  const m = header.match(/^bytes=(.+)$/)
  if (!m) return null
  const ranges: Array<[number, number]> = []
  for (const r of m[1].split(",")) {
    const [s, e] = r.trim().split("-")
    const start = s === "" ? size - parseInt(e, 10) : parseInt(s, 10)
    const end = e === "" ? size - 1 : Math.min(parseInt(e, 10), size - 1)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end) return null
    ranges.push([start, end])
  }
  return ranges.length > 0 ? ranges : null
}

interface LaunchResult {
  version?: string
  exitCode: number | null
  stdout: string
  stderr: string
  /** Runs fn(); on failure re-throws with stdout/stderr appended to the error message */
  assert(fn: () => void | Promise<void>): Promise<void>
}

function buildResult(version: string | undefined, exitCode: number | null, stdout: string, stderr: string): LaunchResult {
  return {
    version,
    exitCode,
    stdout,
    stderr,
    async assert(fn) {
      try {
        await fn()
      } catch (err: any) {
        const msg = err?.message ?? String(err)
        const enhanced = new Error(`${msg}\n\n--- app stdout ---\n${stdout || "(empty)"}\n\n--- app stderr ---\n${stderr || "(empty)"}`)
        enhanced.stack = err?.stack
        throw enhanced
      }
    },
  }
}

interface LaunchOptions {
  appPath: string
  vm?: VmManager
  timeoutMs?: number
  env?: Record<string, string>
  expectedVersion?: string
  updateConfigPath: string
  packageManagerToTest: string
  waitForExit?: boolean
}

export async function launchAndWaitForQuit({
  appPath,
  vm,
  timeoutMs = 20000,
  env = {},
  expectedVersion,
  updateConfigPath,
  packageManagerToTest,
  waitForExit = false,
}: LaunchOptions): Promise<LaunchResult> {
  let child: ChildProcess
  // with its prerelease components, e.g. 1.0.2-beta.1
  const versionRegex = /APP_VERSION:\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/

  const stdio: StdioOptions = ["ignore", "pipe", "pipe"]
  function spawnApp(command: string, args: string[] = [], detached = true, localEnv = env) {
    return spawn(command, args, {
      detached,
      shell: false,
      stdio,
      env: {
        ...process.env,
        AUTO_UPDATER_TEST: "1",
        AUTO_UPDATER_TEST_CONFIG_PATH: updateConfigPath,
        ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER: packageManagerToTest,
        ...localEnv,
      },
    })
  }

  // VM-based execution: prlctl exec runs synchronously (blocks until the process exits),
  // so we build a PowerShell command that sets env vars and runs the app, then parse stdout.
  if (vm) {
    const vmConfigPath = toVmHomePath(updateConfigPath)
    const envVars: Record<string, string> = {
      AUTO_UPDATER_TEST: "1",
      AUTO_UPDATER_TEST_CONFIG_PATH: vmConfigPath,
      ELECTRON_BUILDER_LINUX_PACKAGE_MANAGER: packageManagerToTest,
      // the feed is served on the Parallels host IP, a plain http feed that is not loopback, which electron-updater rejects otherwise
      // (ERR_UPDATER_INSECURE_FEED); the env of the launch wins, e.g. allowInsecureFeed: false for a launch that must be refused
      AUTO_UPDATER_TEST_ALLOW_INSECURE_FEED: "true",
      ...env,
    }
    const setters = Object.entries(envVars)
      .map(([k, v]) => `$env:${k}='${v.replace(/'/g, "''")}'`)
      .join("; ")
    // 2>&1 merges TestApp.exe's stderr into PowerShell's stdout stream so
    // console.error calls (including electron-updater errors) are captured.
    const psCommand = `${setters}; & '${appPath.replace(/'/g, "''")}' 2>&1`

    const output = await vm.exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCommand], { timeout: timeoutMs })

    const match = output.match(versionRegex)
    const version = match?.[1]?.trim()
    if (expectedVersion && version && version !== expectedVersion) {
      throw new Error(`Expected version ${expectedVersion}, got ${version}`)
    }
    return buildResult(version, 0, output, "")
  }

  const platform = os.platform()
  switch (platform) {
    case "darwin": {
      child = spawnApp(appPath)
      break
    }

    case "win32": {
      // Windows refuses to start an executable that another process still holds open: spawn() throws EBUSY (a sharing
      // violation). That happens right after an installer wrote the app, while e.g. an antivirus scan of the new file or the
      // installer's teardown still has it open, so the launch is retried for a while instead of failing the test on it.
      child = await retry(async () => spawnApp(appPath), {
        retries: 30,
        interval: 1000,
        shouldRetry: (e: any) => {
          const isBusy = e?.code === "EBUSY"
          if (isBusy) {
            console.log(`${appPath} is busy (spawn EBUSY), retrying the launch in 1s`)
          }
          return isBusy
        },
      })
      break
    }

    case "linux": {
      const { display } = startXvfb()
      await new Promise(resolve => setTimeout(resolve, 500)) // Give Xvfb time to init

      if (appPath.endsWith(".AppImage")) {
        fs.chmodSync(appPath, 0o755)

        child = spawn(appPath, ["--no-sandbox"], {
          detached: true,
          shell: false,
          stdio,
          env: {
            ...process.env,
            AUTO_UPDATER_TEST: "1",
            AUTO_UPDATER_TEST_CONFIG_PATH: updateConfigPath,
            ...env,
            DISPLAY: display,
            APPIMAGE_EXTRACT_AND_RUN: "1",
          },
        })
      } else {
        child = spawnApp(appPath, ["--no-sandbox"], true, { ...env, DISPLAY: display })
      }
      break
    }

    default:
      throw new Error(`Unsupported platform: ${platform}`)
  }

  return new Promise((resolve, reject) => {
    let version: string | undefined
    let resolved = false
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []

    function resolveResult(code: number | null) {
      resolve(buildResult(version, code, stdoutChunks.join(""), stderrChunks.join("")))
    }

    child.stdout?.on("data", data => {
      const line = data.toString()
      stdoutChunks.push(line)
      const match = line.match(versionRegex)
      if (match) {
        version = match[1].trim()
        if (expectedVersion && version !== expectedVersion) {
          resolved = true
          child.kill()
          reject(new Error(`Expected version ${expectedVersion}, got ${version}`))
        } else if (!waitForExit) {
          // resolve immediately once the version is confirmed
          resolved = true
          resolveResult(0)
        }
        // else: wait for the process to exit so the caller knows the full
        // update+install cycle completed before it does anything further
      }
    })

    child.stderr?.on("data", data => {
      const line = data.toString()
      stderrChunks.push(line)
      // GPU/native crashes produce a FATAL ERROR in stderr that can hang the process
      // during cleanup. If we've already captured the version the probe succeeded —
      // kill and resolve rather than waiting for an exit that never comes.
      if (!resolved && version != null && line.includes("FATAL ERROR")) {
        resolved = true
        child.kill()
        resolveResult(0)
      }
    })

    child.on("error", err => {
      if (!resolved) {
        resolved = true
        reject(err)
      }
    })

    child.on("exit", code => {
      if (!resolved) {
        resolved = true
        resolveResult(code)
      }
    })

    setTimeout(() => {
      if (!resolved) {
        resolved = true
        child.kill()
        reject(new Error(`Timeout after ${timeoutMs}ms\nSTDOUT:\n${stdoutChunks.join("")}\nSTDERR:\n${stderrChunks.join("")}`))
      }
    }, timeoutMs)
  })
}

// ⬇️ Launch Xvfb and validate it starts
export function startXvfb(): { display: string; stop: () => void } {
  const display = `:${Math.ceil(Math.random() * 100)}`
  const proc = spawn("Xvfb", [display, "-screen", "0", "1920x1080x24"], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  })

  let errorOutput = ""
  proc.stderr?.on("data", data => {
    errorOutput += data.toString()
  })

  setTimeout(() => {
    if (!proc.pid || isNaN(proc.pid)) {
      throw new Error(`Xvfb failed to start on ${display}: ${errorOutput}`)
    }
  }, 1000)

  proc.unref()

  const stop = () => {
    if (typeof proc.pid === "number" && !isNaN(proc.pid)) {
      try {
        process.kill(-proc.pid, "SIGTERM")
      } catch (e) {
        // ignore errors — the process may have already exited, and if it didn't, we're still in a docker container and it will be killed when the container stops, so no need to force-kill it here
      }
    }
  }
  // Ensure Xvfb is stopped on main process exit
  ;["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"].forEach(sig => {
    process.once(sig, () => {
      try {
        stop()
      } catch (e) {
        // ignored
      }
    })
  })
  return {
    display,
    stop,
  }
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    createReadStream(filePath)
      .on("data", chunk => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject)
  })
}

export interface VmInstallerOptions {
  /** Args passed to the installer executable (e.g. ["/S"] for NSIS, [] for Squirrel which is silent by default) */
  installerArgs?: string[]
  /** Process name to kill after install completes (stops auto-launched app from the installer event) */
  postInstallKillProcess?: string
  /** PowerShell lines appended after the installer exits — use to verify installation */
  verifyPs: string[]
  /** Timeout in ms for the entire PowerShell execution (default: 180_000) */
  timeout?: number
}

/**
 * Delivers an installer to a Parallels VM via HTTP, verifies its SHA256 checksum,
 * runs it, and executes caller-supplied PowerShell to verify the result.
 * Returns the full PowerShell stdout.
 */
export async function deliverAndInstallInVm(vm: VmManager, installerPath: string, opts: VmInstallerOptions): Promise<string> {
  const hostIP = getParallelsHostIP()
  if (!hostIP) {
    throw new Error("Cannot determine Parallels host IP — no prl*/bridge* interface found")
  }
  if (!/^[\d.]+$/.test(hostIP)) {
    throw new Error(`Unsafe hostIP: ${hostIP}`)
  }

  const expectedSha256 = await sha256File(installerPath)
  if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new Error(`Unexpected SHA256 value: ${expectedSha256}`)
  }

  const { server, port } = await createLocalServer(path.dirname(installerPath), "0.0.0.0")
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Unsafe port: ${port}`)
  }

  const filename = path.basename(installerPath)
  const argsLiteral = (opts.installerArgs ?? []).map(a => `'${a.replace(/'/g, "''")}'`).join(", ")
  const argsPs = argsLiteral ? `@(${argsLiteral})` : "@()"

  const lines = [
    `$tmpDir = $null`,
    `try {`,
    `    $tmpDir = Join-Path $env:TEMP ([Guid]::NewGuid().ToString())`,
    `    New-Item -ItemType Directory -Path $tmpDir | Out-Null`,
    `    $dest = Join-Path $tmpDir 'installer.exe'`,
    `    Invoke-WebRequest -Uri 'http://${hostIP}:${port}/${encodeURIComponent(filename)}' -OutFile $dest -UseBasicParsing`,
    `    $actualHash = (Get-FileHash $dest -Algorithm SHA256).Hash.ToLower()`,
    `    $expectedHash = '${expectedSha256}'`,
    `    if ($actualHash -ne $expectedHash) { Write-Error ("Hash mismatch: $actualHash vs $expectedHash"); exit 1 }`,
    `    Write-Output ('HASH_OK:true')`,
    `    Unblock-File -Path $dest -ErrorAction SilentlyContinue`,
    `    $proc = Start-Process -FilePath $dest -ArgumentList ${argsPs} -PassThru -Wait`,
    `    Write-Output ('INSTALLER_EXIT:' + $proc.ExitCode)`,
    `    if ($proc.ExitCode -ne 0) { Write-Error ("Installer exited $($proc.ExitCode)"); exit 1 }`,
    ...(opts.postInstallKillProcess ? [`    Stop-Process -Name '${opts.postInstallKillProcess.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue`] : []),
    ...opts.verifyPs.map(l => `    ${l}`),
    `} finally {`,
    `    if ($tmpDir) { Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }`,
    `}`,
  ]

  const scriptPath = path.join(homedir(), `.eb-install-${randomUUID()}.ps1`)
  await outputFile(scriptPath, lines.join("\n"))
  const winScriptPath = toVmHomePath(scriptPath)

  try {
    const output = await vm.exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", winScriptPath], {
      timeout: opts.timeout ?? 180_000,
    })
    console.log("[deliverAndInstallInVm] output:", output)
    return output
  } finally {
    server.close()
    await remove(scriptPath).catch(() => {})
  }
}

export interface VmSnapOptions {
  /** Snap package name — used to locate /snap/bin/<name> and to uninstall. */
  snapName: string
  /** Timeout in ms for the entire VM script (default: 3 minutes). */
  timeoutMs?: number
}

/**
 * Delivers a locally-built .snap to a Parallels Ubuntu VM via HTTP, installs it
 * with --dangerous (unsigned), launches it under Xvfb with SNAP_LAUNCH_TEST=1,
 * verifies the app emits ELECTRON_READY:<version>, then uninstalls the snap.
 * Takes a ParallelsVmManager: the script runs in the guest via `prlctl exec … bash -c`, never in a host shell.
 */
export async function deliverAndInstallSnapInVm(vm: ParallelsVmManager, snapPath: string, opts: VmSnapOptions): Promise<{ version: string }> {
  const hostIp = getParallelsHostIP()
  if (!hostIp) {
    throw new Error("Cannot find Parallels host IP — is Parallels Desktop running?")
  }

  const snapFile = path.basename(snapPath)
  const expectedHash = await sha256File(snapPath)
  // snap forces package names to lowercase at install time
  const snapBinaryName = opts.snapName.toLowerCase()

  const { server, port } = await createLocalServer(path.dirname(snapPath), "0.0.0.0")

  const script = `set -euo pipefail
SNAP_FILE="/tmp/${snapFile}"
SNAP_URL="http://${hostIp}:${port}/${encodeURIComponent(snapFile)}"
cleanup() {
  sudo snap remove ${snapBinaryName} 2>/dev/null || true
  rm -f "$SNAP_FILE" || true
}
trap cleanup EXIT
curl -fsSL "$SNAP_URL" -o "$SNAP_FILE"
ACTUAL=$(sha256sum "$SNAP_FILE" | cut -d' ' -f1)
if [ "$ACTUAL" != "${expectedHash}" ]; then
  echo "hash mismatch: expected ${expectedHash} got $ACTUAL" >&2
  exit 1
fi
sudo snap install --dangerous "$SNAP_FILE"
RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
WAYLAND_SOCK="\$RUNTIME_DIR/wayland-0"
XVFB_BIN=$(command -v xvfb-run 2>/dev/null || echo "")
echo "DEBUG display: RUNTIME_DIR=\$RUNTIME_DIR wayland-0=$([ -S "\$WAYLAND_SOCK" ] && echo present || echo absent) xvfb-run=\${XVFB_BIN:-absent}" >&2
if [ -S "\$WAYLAND_SOCK" ]; then
  echo "DEBUG: using Wayland" >&2
  OUTPUT=$(XDG_RUNTIME_DIR="\$RUNTIME_DIR" SNAP_LAUNCH_TEST=1 timeout 30 /snap/bin/${snapBinaryName} --no-sandbox --disable-gpu --disable-dev-shm-usage --ozone-platform=wayland 2>&1 || true)
elif [ -n "\$XVFB_BIN" ]; then
  echo "DEBUG: using xvfb-run" >&2
  OUTPUT=$(SNAP_LAUNCH_TEST=1 xvfb-run -a --server-args="-ac -screen 0 1024x768x24" timeout 30 /snap/bin/${snapBinaryName} --no-sandbox --disable-gpu --disable-dev-shm-usage --ozone-platform=x11 2>&1 || true)
else
  echo "DEBUG: using headless" >&2
  OUTPUT=$(SNAP_LAUNCH_TEST=1 timeout 30 /snap/bin/${snapBinaryName} --no-sandbox --disable-gpu --disable-dev-shm-usage --ozone-platform=headless 2>&1 || true)
fi
VERSION=$(echo "$OUTPUT" | grep -oP '(?<=ELECTRON_READY:)\\S+' | head -1 || true)
if [ -z "$VERSION" ]; then
  echo "ELECTRON_READY not found in output:" >&2
  echo "$OUTPUT" >&2
  exit 1
fi
echo "VERSION:$VERSION"
`

  try {
    const output = await vm.exec("bash", ["-c", script], { timeout: opts.timeoutMs ?? 3 * 60 * 1000 })
    const match = output.match(/VERSION:(\S+)/)
    if (!match) {
      throw new Error(`VERSION line not found in VM output:\n${output}`)
    }
    return { version: match[1] }
  } finally {
    server.close()
  }
}

/**
 * Returns true if the current user can run `sudo snap` non-interactively.
 * Requires a scoped sudoers entry, e.g.:
 *   <user> ALL=(root) NOPASSWD: /usr/bin/snap install *, /usr/bin/snap remove *
 */
export function canSudoSnap(): boolean {
  try {
    execSync("sudo -n snap install --help", { stdio: "pipe" })
    return true
  } catch (e: any) {
    const stderr: string = (e.stderr ?? "").toString()
    // sudo denied → stderr begins with "sudo:" (e.g. "sudo: a password is required")
    // snap ran → stderr is snap's own help/error text, not "sudo:"
    return stderr.length > 0 && !stderr.startsWith("sudo:")
  }
}

/**
 * Installs a locally-built .snap directly on the current Linux machine,
 * launches it under Xvfb with SNAP_LAUNCH_TEST=1, verifies ELECTRON_READY,
 * and unconditionally uninstalls the snap on completion.
 *
 * Requires a scoped sudoers entry:
 *   echo "$(whoami) ALL=(root) NOPASSWD: /usr/bin/snap install *, /usr/bin/snap remove *" | sudo tee /etc/sudoers.d/eb-snap-test
 */
export async function installAndLaunchSnapLocally(snapPath: string, opts: VmSnapOptions): Promise<{ version: string }> {
  const { snapName, timeoutMs = 3 * 60 * 1000 } = opts

  execSync(`sudo snap install --dangerous ${snapPath}`, { stdio: "inherit" })

  try {
    const output = await launchSnapBinary(`/snap/bin/${snapName}`, timeoutMs)
    const match = output.match(/ELECTRON_READY:(\S+)/)
    if (!match) {
      throw new Error(`ELECTRON_READY not found in output:\n${output}`)
    }
    return { version: match[1] }
  } finally {
    try {
      execSync(`sudo snap remove ${snapName}`, { stdio: "inherit" })
    } catch {
      // best-effort — don't mask the original error
    }
  }
}

/**
 * Launch the snap binary under Xvfb and wait for the app to signal readiness.
 *
 * The binary must be the test-app-one Electron executable, which writes
 * "ELECTRON_READY:<version>" to stdout when SNAP_LAUNCH_TEST=1 is set.
 * The process is SIGKILLed immediately after that line is detected —
 * Chromium's exit-cleanup path hangs indefinitely in Docker containers
 * without running system services (snapd, D-Bus, GPU), so we never wait
 * for a natural exit.
 */
export async function launchSnapBinary(binaryPath: string, timeoutMs = 30_000): Promise<string> {
  const xvfb = startXvfb()
  await new Promise(resolve => setTimeout(resolve, 500))

  const child = spawn(binaryPath, ["--no-sandbox", "--disable-gpu"], {
    detached: false,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      DISPLAY: xvfb.display,
      SNAP_LAUNCH_TEST: "1",
      // XDG_RUNTIME_DIR=/run/user/0 is set in the Docker image for snapcraft's
      // StateService.  Chromium sees a valid runtime dir and looks for a D-Bus
      // session socket at $XDG_RUNTIME_DIR/bus.  Without a running session daemon
      // the AT-SPI bridge hangs trying to connect; pointing to /dev/null makes
      // libdbus fail fast (ENOENT) rather than blocking indefinitely.
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "unix:path=/dev/null",
    },
  })

  const chunks: string[] = []

  return new Promise<string>((resolve, reject) => {
    let done = false

    const finish = (err?: Error) => {
      if (done) return
      done = true
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore — process may have already exited
      }
      xvfb.stop()
      if (err) {
        reject(err)
      } else {
        resolve(chunks.join(""))
      }
    }

    child.stdout?.on("data", (d: Buffer) => {
      chunks.push(d.toString())
      if (!done && chunks.join("").includes("ELECTRON_READY:")) {
        finish()
      }
    })

    child.stderr?.on("data", (d: Buffer) => {
      chunks.push(d.toString())
    })

    child.on("error", (e: Error) => finish(e))

    child.on("exit", (code: number | null) => {
      if (!done) {
        if (code !== null && code !== 0) {
          finish(new Error(`Binary exited with code ${code}\n${chunks.join("")}`))
        } else {
          // Exited cleanly without producing ELECTRON_READY — treat as success
          // (the signal may have been received before the exit event fired)
          finish()
        }
      }
    })

    setTimeout(() => {
      if (!done) {
        finish(new Error(`Binary launch timed out after ${timeoutMs}ms\nSTDOUT+STDERR:\n${chunks.join("")}`))
      }
    }, timeoutMs)
  })
}
