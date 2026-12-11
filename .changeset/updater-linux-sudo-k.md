---
"electron-updater": major
---

fix(updater)!: `sudo` runs each command of a deb, rpm or pacman update install with `-k`: it ignores the credentials it has cached and caches none, so where sudoers requires a password, it asks for it for every command. See https://www.electron.build/docs/migration/v27-runtime-changes#linux-update-checked-copy
