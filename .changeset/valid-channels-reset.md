---
"electron-updater": major
---

fix(updater)!: `autoUpdater.channel` takes a channel name or `null`: assigning anything but a non-empty string, `null` or `undefined`, such as `""` or the `false` of `isBeta && "beta"`, throws `ERR_UPDATER_INVALID_CHANNEL`, on the first assignment too (electron-updater 6 checked an assignment only once a value other than `null` or `undefined` had been assigned; it used the channel of the update configuration for a falsy value, such as `""` or `false`, and any other value, such as a number, as the channel name). `null` resets the channel to the one of the update configuration. See https://www.electron.build/docs/migration/v27-runtime-changes#autoupdater-channel-validated
