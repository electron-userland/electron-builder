---
"electron-updater": major
---

fix(updater)!: with `pkexec` or `sudo`, and in an app that runs as root, a deb, rpm or pacman update is installed by a short `/bin/sh` script that root runs: it copies the package into a new directory only root can use as `update.deb`, `update.rpm` or `update.pacman`, after the updater's package type, checks the copy's checksum and installs the copy. The polkit (pkexec) authentication dialog names `/bin/sh`, polkit or sudoers rules that name the package manager do not apply to the install (where `sudo` elevates the install, it asks for the password on the app's terminal), and the `apt-get` / `pacman` repair runs only after the package manager failed. See https://www.electron.build/docs/migration/v27-runtime-changes#linux-update-checked-copy
