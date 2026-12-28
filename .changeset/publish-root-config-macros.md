---
"app-builder-lib": patch
---

fix(publish): macros such as `${version}`, `${productName}` and `${env.NAME}` in the root `publish` configuration are expanded for the uploads of the artifacts `afterAllArtifactBuild` returns and for the files of `electron-builder publish -f`; `${os}`, which only a platform defines, stays as written there, with a warning, and does not fail the build. A publishing build with `afterAllArtifactBuild` expands those macros at build start, so one that cannot be expanded fails the build before anything is packed.
