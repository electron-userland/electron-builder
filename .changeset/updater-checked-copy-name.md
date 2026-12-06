---
"electron-updater": patch
---

fix(updater): root's checked copy of a deb, rpm or pacman update is named after the updater's package type (`update.deb`, `update.rpm`, `update.pacman`), whatever the downloaded file is named, so apt, dnf, yum and zypper take it as a local package
