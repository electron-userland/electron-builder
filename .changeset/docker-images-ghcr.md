---
"electron-builder": major
---

feat(docker)!: electron-builder's Docker images are published to the GitHub Container Registry as `ghcr.io/electron-userland/builder`, with the same moving tags (`latest`, `22`, `24`, `wine`, `wine-mono`, `wine-chrome`, `<node>-wine`, …); Docker Hub's `electronuserland/builder` gets no updates. Replace `electronuserland/builder` with `ghcr.io/electron-userland/builder` in `docker run`, `FROM` lines and CI, and where you pinned a dated tag (`<tag>-MM.YY`), pin a versioned tag (`<tag>-<version>`, e.g. `24-wine-27.0.0`) or a digest. See https://www.electron.build/docs/migration/v27-build-changes#docker-images-moved-to-ghcr
