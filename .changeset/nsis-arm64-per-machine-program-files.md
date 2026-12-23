---
"app-builder-lib": major
---

fix(nsis)!: on Windows on ARM, a new per-machine installation by an NSIS installer for `arm64` without `x64` goes to `Program Files` instead of `Program Files (x86)` (an existing installation keeps its folder), and building such an installer with `perMachine: true` or `oneClick: false` warns once about it. See https://www.electron.build/docs/migration/v27-build-changes#nsis-arm64-per-machine-program-files
