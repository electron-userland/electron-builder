---
"app-builder-lib": patch
---

fix(publish): macros such as `${version}`, `${productName}` and `${env.NAME}` in the root `publish` configuration are expanded again for the uploads of the artifacts `afterAllArtifactBuild` returns, as in v26, and `${os}`, which only a platform defines, stays as written there instead of failing the build; the 27.0.0 alphas passed every macro to the publisher unexpanded.
