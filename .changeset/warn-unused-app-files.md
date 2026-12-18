---
"app-builder-lib": minor
---

feat: warn when the packaged app ships at least 1 MB of either kind of file it never loads: native binaries (`.node`, `.dll`, `.dylib`, `.so`, and outside Windows builds `.exe`) built for another platform or arch (a `prebuilds/<platform>-<arch>/` directory or a package whose `package.json` `os`/`cpu` names another target; both arches count as loaded in a macOS universal build), or JavaScript/CSS source maps. The warning names the largest packages and links to the docs on excluding them; nothing is removed and it never fails the build. The `electronLanguages` docs now say it trims Electron's locale files
