---
"app-builder-lib": patch
---

fix(publish): macros such as `${version}`, `${productName}` and `${env.NAME}` in the root `publish` configuration are expanded again for the uploads of the artifacts `afterAllArtifactBuild` returns, as in v26, and for the files of `electron-builder publish -f`, and `${os}`, which only a platform defines, stays as written there, with a warning, instead of failing the build; the 27.0.0 alphas passed every macro to the publisher unexpanded. A publishing build with `afterAllArtifactBuild` expands those macros at build start, so one that cannot be expanded fails the build before anything is packed.
