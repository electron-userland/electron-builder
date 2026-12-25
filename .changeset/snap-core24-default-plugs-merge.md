---
"app-builder-lib": major
---

feat(snap): `"default"` in `snapcraft.core24.plugs` merges the other entries into the full default plug set, deduplicated by name; for a non-classic build the set includes `browser-support` and, without the `gnome` extension or destructive mode, the content-snap plugs. A descriptor object overrides a default plug's attributes; a `null` descriptor removes a default content-snap plug or resets `browser-support` to the snapd defaults

See https://www.electron.build/docs/migration/v27-runtime-changes#snap-core24-default-in-plugs-merges-the-full-default-set
