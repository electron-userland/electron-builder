---
"electron-updater": major
---

fix(updater)!: a deb/rpm/pacman update is elevated with `pkexec`, else `sudo`, and root reads the downloaded package on stdin; gksudo, kdesudo and beesu are not used. See https://www.electron.build/docs/migration/v27-runtime-changes#linux-gksudo-kdesudo-and-beesu-are-not-used
