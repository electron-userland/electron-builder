---
"app-builder-lib": minor
---

feat: warn when the packaged app ships at least 1 MB of files it never loads: native binaries built for another platform or arch (a `prebuilds/<platform>-<arch>/` directory or a package whose `package.json` `os`/`cpu` names another target), or JavaScript/CSS source maps. The warning names the largest packages and links to the docs on excluding them; nothing is removed. The `electronLanguages` docs now say it trims Electron's locale files
