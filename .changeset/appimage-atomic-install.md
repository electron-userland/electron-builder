---
"electron-updater": patch
---

fix: an AppImage update is staged next to the installed AppImage and atomically renamed into place, without running any external command, so a failed install keeps the installed AppImage.
