---
"app-builder-lib": patch
---

fix(nsis): keep the desktop and Start menu shortcuts working when one is opened during an update. Before, Windows followed the old executable while the installer moved it aside, so the shortcut was left pointing into `%TEMP%`, and later updates did not repair it. After, the installer sets such a shortcut back to the installed app.
