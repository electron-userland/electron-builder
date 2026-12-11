---
"electron-builder-squirrel-windows": major
"app-builder-lib": patch
---

fix(squirrel)!: use `GH_TOKEN` / `GITHUB_TOKEN` for `squirrelWindows.remoteReleases` only when it is `true` or starts with `https://github.com/`; for a repository on another host that needs a token, set `squirrelWindows.remoteToken`. See https://www.electron.build/docs/migration/v27-build-changes#squirrel-remote-releases-token
