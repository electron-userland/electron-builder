---
"electron-updater": major
---

fix(updater)!: `autoUpdater.channel` takes a channel name or `null`: assigning anything but a non-empty string, `null` or `undefined`, such as `""` or the `false` of `isBeta && "beta"`, throws `ERR_UPDATER_INVALID_CHANNEL`, on the first assignment too (electron-updater 6 checked only later assignments and used the channel of the update configuration for such a value). `null` resets the channel to the one of the update configuration. See https://www.electron.build/docs/migration/v27-runtime-changes#autoupdater-channel-validated
