---
"electron-builder": major
---

feat!: `createTargets(..., arch: "all")` expands to x64 + arm64 on Windows and Linux (electron-builder 26: x64 + ia32) and logs a warning once. Electron 44 removed Windows ia32 builds, and Linux ia32 zips ended at Electron 19. Request `ia32` explicitly to build it on Electron <= 43. See https://www.electron.build/docs/migration/v27-build-changes#arch-all-now-expands-to-x64-and-arm64-32-bit-fails-fast-on-electron-44
