# Architecture & Multi-Arch Builds

electron-builder can produce builds for multiple CPU architectures. This page covers architecture support by platform, how to build universal macOS binaries, and cross-compilation considerations.

## Supported Architectures by Platform

| Platform | Architecture | CLI Flag | Notes |
|---|---|---|---|
| macOS | x64 | `--x64` | Intel Macs |
| macOS | arm64 | `--arm64` | Apple Silicon (M1/M2/M3/M4) |
| macOS | universal | `--universal` | Runs natively on both Intel and Apple Silicon |
| Windows | x64 | `--x64` | Most common desktop target |
| Windows | ia32 | `--ia32` | 32-bit; legacy support. Requires `electronVersion` <= 43.x — [Electron 44 removed Windows ia32 builds](https://github.com/electron/electron/pull/51816) |
| Windows | arm64 | `--arm64` | Windows on ARM (Surface Pro X, etc.) |
| Linux | x64 | `--x64` | Standard 64-bit x86 Linux |
| Linux | arm64 | `--arm64` | Raspberry Pi 4+, ARM servers, cloud instances |
| Linux | armv7l | `--armv7l` | Raspberry Pi 3 and older, 32-bit ARM. Requires `electronVersion` <= 43.x — [Electron 44 removed Linux armv7l builds](https://github.com/electron/electron/pull/51816) |

:::note[32-bit support ends with Electron 43]
Electron 44 removed Windows ia32 and Linux armv7l builds ([electron/electron#51816](https://github.com/electron/electron/pull/51816)). To keep shipping those architectures, stay on Electron <= 43.x — the v43 series is supported until its end-of-life in January 2027. electron-builder fails fast with a configuration error when such a build is requested against Electron 44+ (downgraded to a warning when a custom `electronDist` or Electron mirror is configured).
:::

## Specifying Architecture

### CLI

```bash
# Build for a specific architecture
electron-builder --mac --x64
electron-builder --mac --arm64
electron-builder --mac --universal

# Build multiple architectures in sequence
electron-builder --win --x64 --arm64

# Build for all configured targets and architectures
electron-builder --mac --win --linux
```

### Configuration

```yaml
mac:
  target:
    - target: dmg
      arch:
        - x64
        - arm64
        - universal
    - target: zip
      arch: universal
```

:::note[v27: the "all" arch of createTargets() expands to x64 + arm64]
On Windows and Linux, the `"all"` arch of `createTargets(platforms, type, "all")` expands to **x64 + arm64**. Request `ia32` (or `armv7l`) explicitly to build 32-bit. See [What's New in v27](./migration/whats-new-v27.md).
:::

## macOS: Universal Binaries

A **universal binary** contains both x64 and arm64 slices in a single executable. It runs natively on Intel Macs and Apple Silicon without Rosetta 2 translation.

### Building Universal

```bash
electron-builder --mac --universal
```

Or set in configuration:

```yaml
mac:
  target:
    - target: dmg
      arch: universal
```

electron-builder downloads both x64 and arm64 Electron binaries, then merges them using `lipo`.

### How ASAR Merging Works

When building a universal binary, electron-builder must merge two ASAR archives (one per architecture). This works automatically for pure JavaScript. For native modules:

```yaml
mac:
  universal:                # v27: universal-build options live under mac.universal
    mergeASARs: true        # Default: true — merge the two per-arch ASARs into one
    singleArchFiles: ""     # Glob of files allowed in only one of the two ASARs; unpacked matches are not lipo-merged
    x64ArchFiles: ""        # Glob of single-arch Mach-O files that are identical in both builds
```

### Arch-Specific Native Modules

If you have native modules that differ between x64 and arm64, you must configure which files should remain architecture-specific:

```yaml
mac:
  universal:
    mergeASARs: true
    singleArchFiles: "node_modules/canvas/**"   # only exists in x64
```

Mach-O files that differ between the x64 and arm64 builds are merged with `lipo` automatically, and files that are already universal in both builds are kept as they are. A single-arch Mach-O file that is identical in both builds (for example the same x64 binary shipped in both) fails the build unless `x64ArchFiles` matches it:

```yaml
mac:
  universal:
    mergeASARs: true
    x64ArchFiles: "node_modules/my-module/build/Release/my_module.node"
```

### Verifying a Universal Binary

```bash
# Check that both slices are present
lipo -info dist/mac-universal/MyApp.app/Contents/MacOS/MyApp
# Should output: Architectures in the fat file: x64 arm64

# Check a framework
lipo -info "dist/mac-universal/MyApp.app/Contents/Frameworks/Electron Framework.framework/Electron Framework"
```

### Universal vs. Separate Builds

| Approach | Pros | Cons |
|---|---|---|
| Universal (`universal`) | Single download for all users | ~2x file size |
| Separate (`x64` + `arm64`) | Smaller download per user | Two separate release artifacts |

Most consumer apps ship universal binaries for the best user experience. If binary size is critical, ship separate architectures. For auto-update, build them in one run (see [Several architectures](./features/auto-update.md#several-architectures)).

## Windows ARM64

Windows ARM64 builds run natively on ARM-based Windows devices (Surface Pro X, Snapdragon-based laptops, etc.).

```bash
electron-builder --win --arm64
```

:::note[Cross-compilation from x64]
Windows ARM64 builds can be cross-compiled from an x64 Windows machine. The Electron binary for ARM64 is downloaded automatically.
:::

## Linux ARM

Linux ARM builds are commonly used for:
- **Raspberry Pi** — `armv7l` (Pi 3 and older) or `arm64` (Pi 4+)
- **ARM servers** — `arm64` (AWS Graviton, Ampere Altra, etc.)
- **Embedded Linux** — `armv7l`

```bash
# For Raspberry Pi 4+ and ARM servers
electron-builder --linux --arm64

# For older Raspberry Pi (32-bit OS)
electron-builder --linux --armv7l
```

### Building Linux ARM on x64

Linux ARM can be built on an x64 machine using QEMU emulation via Docker:

```bash
# Install QEMU support (one-time setup)
docker run --privileged --rm tonistiigi/binfmt --install arm64,arm

# Build ARM64 AppImage
docker run --rm \
  -v ${PWD}:/project \
  -v ~/.cache/electron:/root/.cache/electron \
  -v ~/.cache/electron-builder:/root/.cache/electron-builder \
  --platform linux/arm64 \
  ghcr.io/electron-userland/builder \
  /bin/bash -c "npm ci && npx electron-builder --linux --arm64"
```

## Cross-Platform Builds

### Building Windows on Linux/macOS

Use the Wine-based Docker image:

```bash
docker run --rm \
  -v ${PWD}:/project \
  -v ~/.cache/electron:/root/.cache/electron \
  -v ~/.cache/electron-builder:/root/.cache/electron-builder \
  ghcr.io/electron-userland/builder:wine \
  /bin/bash -c "npm ci && npx electron-builder --win"
```

Wine is used to run NSIS (which generates the `.exe` installer). The Electron binary itself is compiled natively — Wine is only needed for the installer tool.

### Building Linux on macOS

Linux builds require either a native Linux machine or Docker:

```bash
docker run --rm \
  -v ${PWD}:/project \
  -v ~/.cache/electron:/root/.cache/electron \
  -v ~/.cache/electron-builder:/root/.cache/electron-builder \
  ghcr.io/electron-userland/builder \
  /bin/bash -c "npm ci && npx electron-builder --linux"
```

The `ghcr.io/electron-userland/builder` images include `flatpak` and `flatpak-builder`; the old Docker Hub images up to `-05.26` include neither. To build the `flatpak` target this way, the configuration needs `flatpak.additionalArgs` with the two arguments for unprivileged containers (`--disable-rofiles-fuse` and `--disable-sandbox`), and a volume keeps the downloaded runtime between runs — see [Flatpak in the Docker Images](features/multi-platform-build.md#flatpak-in-the-docker-images).

### Building AppX on macOS (via Parallels VM)

For AppX (Windows Store), `MakeAppx.exe` requires Windows. When building on macOS with Parallels Desktop (Pro Edition), electron-builder automatically detects and uses the running Windows VM.

See [Multi Platform Build](features/multi-platform-build.md) for full Docker documentation.

## Native Modules and Architecture

Native modules (`.node` files) are compiled for a specific architecture and cannot be used in a different architecture without recompilation.

In practice, electron-builder handles this automatically during the build process when `nativeModules.npmRebuild: true` (the default; in v27 the native-module options `npmRebuild`, `nodeGypRebuild`, `buildDependenciesFromSource`, and `rebuildMode` live under `nativeModules`).

:::note[v27: node_modules are arch/os-filtered (except macOS universal)]
electron-builder filters `node_modules` by each package's `package.json` `cpu` / `os` fields against the **target** arch and platform on every build except a macOS `universal` build. A dependency that declares an incompatible `cpu`/`os` for the target is left out of the packaged app. This is usually what you want; if you *intentionally* bundle a cross-arch/cross-os optional binary, include it explicitly via `extraResources` / `files`.
:::

For packages that keep their binaries in one optional package per platform, such as `sharp`, see [Packages with Per-Platform Binaries](package-managers.md#per-platform-binaries).

### Universal Binary with Native Modules

Building a universal macOS binary with native modules requires that each native module has both x64 and arm64 variants. If a module only has one architecture, you'll need to use `singleArchFiles` to keep it arch-specific:

```yaml
mac:
  universal:
    mergeASARs: true
    singleArchFiles: "node_modules/serialport/**/*.node"
```

Or if you can compile the module for both architectures, the universal build will merge them automatically via `lipo`.

## Architecture in GitHub Actions

Build multiple platforms in parallel using a matrix. Keep the architectures of one platform in one job: separate jobs overwrite each other's [update metadata](./features/auto-update.md#several-architectures).

```yaml
jobs:
  build:
    strategy:
      matrix:
        include:
          - os: macos-latest
            args: --mac --universal
          - os: windows-latest
            args: --win --x64 --arm64
          - os: ubuntu-latest
            args: --linux --x64

    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
          cache: npm
      - run: npm ci
      - run: npx electron-builder ${{ matrix.args }} --publish always
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          ELECTRON_BUILDER_UPDATE_SIGN_KEY: ${{ secrets.ELECTRON_BUILDER_UPDATE_SIGN_KEY }}
```

## Related Pages

- [GitHub Actions](features/github-actions.md) — full CI/CD workflows
- [Multi Platform Build](features/multi-platform-build.md) — Docker images and cross-compilation
- [macOS Configuration](mac.md) — `mac.universal.mergeASARs`, `mac.universal.singleArchFiles`, `mac.universal.x64ArchFiles`
- [Target Selection](targets.md) — choosing the right target format per platform
