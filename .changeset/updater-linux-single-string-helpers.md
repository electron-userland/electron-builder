---
"electron-updater": major
---

fix(updater)!: gksudo, kdesudo and beesu are not used to install a deb, rpm or pacman update: `pkexec` elevates the install, else `sudo`, and both run the install of the copy that root checks. Where one of these helpers is installed and `pkexec` is not, `sudo` asks for the password on the app's terminal or, with classic sudo, through an askpass helper, and electron-updater logs a warning once per updater. See https://www.electron.build/docs/migration/v27-runtime-changes#linux-gksudo-kdesudo-and-beesu-are-not-used
