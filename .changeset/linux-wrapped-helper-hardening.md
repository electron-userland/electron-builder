---
"electron-updater": major
---

fix(updater)!: on Linux, the elevation helper (`pkexec`, else `sudo`) and the package manager of a deb/rpm/pacman update run only from `/usr/sbin`, `/usr/bin`, `/sbin` and `/bin`, by absolute path, never a copy elsewhere in the app's `PATH`: a `pkexec` found only elsewhere is skipped with a warning, and a package manager found in none of them, or neither `pkexec` nor `sudo` there, fails the update with `ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND`. See https://www.electron.build/docs/migration/v27-runtime-changes#linux-update-elevation
