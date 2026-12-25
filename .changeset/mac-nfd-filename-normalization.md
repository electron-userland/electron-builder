---
"app-builder-lib": patch
---

fix(mac): the signature of a signed `.app` with non-ASCII file or directory names (such as `café.txt` or a nested `앱 Helper.app`) stays valid in a DMG, whatever `dmg.filesystem` is
