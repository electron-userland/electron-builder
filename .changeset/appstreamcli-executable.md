---
"app-builder-lib": patch
"builder-util": patch
---

feat(linux): new `toolsets.executables` key `appstreamcli`, with the default locations `/usr/bin/appstreamcli` and `/usr/local/bin/appstreamcli` on Linux and the Homebrew locations on macOS. Like every other host program it is started by absolute path, never by a name looked up on `PATH`. The tool is optional for `linux.metainfo` validation — when it is not installed at those locations the `appstreamcli validate --no-net` run is skipped — and the flatpak target fails the build up front with instructions when a staged metainfo file needs it.
