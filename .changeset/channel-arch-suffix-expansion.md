---
"app-builder-lib": major
---

fix(app-builder-lib): expand lower channels when the channel name has a suffix

With `generateUpdatesFilesForAllChannels` enabled and a publish provider other than GitHub, the base channel is read off the front of the channel name and the suffix is reattached to the expanded channels, so a per-arch feed configured as `channel: "${channel}-${arch}"` gets the update files of the lower channels too: `beta-arm64` yields `beta-arm64` and `alpha-arm64`, and `latest-arm64` yields all three.

Breaking: with a publish provider other than GitHub, a suffixed `beta-*` channel publishes 2 update files and a suffixed `latest-*` channel 3 (electron-builder 26: 1), so a `latest-x64` publish overwrites `beta-x64.yml`/`alpha-x64.yml` in the same bucket. Turn off `generateUpdatesFilesForAllChannels` if you rely on a suffixed channel publishing one update file.

See https://www.electron.build/docs/migration/v27-build-changes#suffixed-update-channels-now-expand-to-lower-channels
