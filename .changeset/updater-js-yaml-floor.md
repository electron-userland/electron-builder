---
"electron-updater": patch
---

fix(updater): electron-updater requires js-yaml `^4.3.2`, and rejects a channel file (`latest*.yml`) full of YAML merge keys quickly with `ERR_UPDATER_INVALID_UPDATE_INFO`
