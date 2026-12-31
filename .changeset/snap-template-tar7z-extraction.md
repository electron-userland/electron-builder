---
"app-builder-lib": patch
---

fix: extract `.tar.7z` snap template archives through both compression layers, so a default-config snap contains the template's files (`desktop-init.sh` etc.). The cache directory of a `.tar.7z` toolset is named without `.tar`, so a cached template that holds only the inner tar is downloaded again.
