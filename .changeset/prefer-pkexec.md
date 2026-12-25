---
"electron-updater": patch
---

fix(updater): elevate Linux package installs with pkexec (polkit) whenever it is installed, else sudo; gksudo, kdesudo and beesu are not used, and the updater logs once when one of them is installed
