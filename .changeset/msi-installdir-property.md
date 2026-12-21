---
"app-builder-lib": patch
---

fix(msi): make the documented `INSTALLDIR` property set the install directory. `msiexec /i app.msi INSTALLDIR="C:\Program Files\MyCompany\MyApp"` sets the install directory of an installation that an administrator, or a deployment that runs as SYSTEM (Intune, Configuration Manager), starts. `APPLICATIONFOLDER` keeps working; if both are given, `INSTALLDIR` wins. Neither is a secure property, so Windows Installer drops them when a standard user starts an installation that it elevates, which installs into the default directory. The directory is not remembered on an upgrade; pass the property again. A deployment that passes `INSTALLDIR` installs the app into that directory, so a detection rule that names the default path has to name that directory. An `msiProjectCreated` hook that sets `APPLICATIONFOLDER` with `SetProperty` or `SetDirectory` conflicts with the template's `SetProperty`: remove it.
