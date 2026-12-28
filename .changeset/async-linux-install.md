---
"electron-updater": patch
---

fix(updater): install deb/rpm/pacman updates without freezing the app while the elevation dialog is open. `quitAndInstall()` and `installPendingUpdateIfAvailable()` run the package manager asynchronously and quit once it finished; the on-quit install is synchronous, and other platforms are unaffected. The package manager's output goes to a file, not a pipe, so quitting the app mid-install does not kill it with SIGPIPE, and a failed install's error ends with what it wrote to stderr
