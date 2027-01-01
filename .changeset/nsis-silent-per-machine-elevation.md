---
"app-builder-lib": patch
---

fix(nsis): a silent install (`/S`) of an assisted installer that is in the per-machine mode without an installation to update (such as with `nsis.selectPerMachineByDefault: true`) asks for elevation when it is not run with administrator rights. When the UAC prompt of a silent install or update is declined, the installer exits with code `1223`; with `nsis.allowElevation: false` it exits with code `740` without a prompt. Pass `/currentuser` for a per-user silent install without elevation. See https://www.electron.build/docs/migration/v27-runtime-changes#nsis-silent-per-machine-install-elevates
