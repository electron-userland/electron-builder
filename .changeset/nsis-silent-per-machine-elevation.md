---
"app-builder-lib": patch
---

fix(nsis): a silent install (`/S`) of an assisted installer built with `nsis.selectPerMachineByDefault: true` now elevates when it is not run as an administrator and there is no installation to update. It selected the per-machine mode but, unlike a silent update of a per-machine installation or `/S /allusers`, did not ask for elevation, so it tried to install into Program Files and `HKEY_LOCAL_MACHINE` without the rights to. Interactive installs, one-click installers and `perMachine: true` installers are unchanged
