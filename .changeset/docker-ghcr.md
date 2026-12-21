---
"docker": major
---

feat(docker)!: publish the images to the GitHub Container Registry as `ghcr.io/electron-userland/builder`, with a signed build provenance attestation per image; Docker Hub's `electronuserland/builder` gets no updates. The dated tags (`<image>-MM.YY`, e.g. `22-wine-mono-10.26`) are replaced by tags with the version of this package (`<image>-<version>`, e.g. `22-wine-mono-27.0.0`), which are immutable: a deploy never overwrites a versioned tag. The moving tags (`<node>`, `<node>-wine`, `latest`, `wine`, …) are unchanged. See https://www.electron.build/docs/migration/v27-build-changes#docker-images-moved-to-ghcr
