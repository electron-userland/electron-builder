---
"electron-updater": patch
---

fix(updater): the install on quit gives the deb, rpm or pacman package manager temp files as stdout and stderr, not pipes, so a package manager that is running when the app is killed is not stopped by SIGPIPE half way through the install
