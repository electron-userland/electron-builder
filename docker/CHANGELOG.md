# docker

## 27.0.0-alpha.2
### Major Changes

- Feat(docker)!: publish the images to the GitHub Container Registry as `ghcr.io/electron-userland/builder` instead of Docker Hub's `electronuserland/builder`, which is no longer updated, with a signed build provenance attestation per image. The dated tags (`<image>-MM.YY`, e.g. `22-wine-mono-10.26`) are replaced by tags with the version of this package (`<image>-<version>`, e.g. `22-wine-mono-27.0.0`), which are immutable: a deploy never overwrites a versioned tag. The moving tags (`<node>`, `<node>-wine`, `latest`, `wine`, …) are unchanged _[`#10656`](https://github.com/electron-userland/electron-builder/pull/10656) [`cbc5a2b`](https://github.com/electron-userland/electron-builder/commit/cbc5a2b4e20ca54613a6ebfba3852358d7e7486d)_

## 26.12.0-alpha.1
### Patch Changes

- Chore(docker): update Node.js 24 to 24.22.0 and Node.js 22 to 22.23.3 in the images _[`#10341`](https://github.com/electron-userland/electron-builder/pull/10341) [`6ef5c23`](https://github.com/electron-userland/electron-builder/commit/6ef5c230a6cabacb526a2dd8411aaaaeb2f5fd89)_
- Chore(docker): update Node.js 24 to 24.22.1 and Node.js 22 to 22.23.4 in the images (October 2026 security releases) _[`#10381`](https://github.com/electron-userland/electron-builder/pull/10381) [`5172ff6`](https://github.com/electron-userland/electron-builder/commit/5172ff6a3c59f11f490834439912bd41b9b54bdc)_

## 26.12.0-alpha.0
### Minor Changes

- Feat(docker): install `flatpak` and `flatpak-builder` (from the Flatpak team's PPA), `elfutils`, `zstd` and `fuse3` in the base image, and add the `flathub` remote for root, so every image can build the flatpak target _[`#10334`](https://github.com/electron-userland/electron-builder/pull/10334) [`8aefb0b`](https://github.com/electron-userland/electron-builder/commit/8aefb0b567d4b77a3fc2af86796e537687db1c2e)_
