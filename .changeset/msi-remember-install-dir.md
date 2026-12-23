---
"app-builder-lib": minor
---

feat(msi): remember the install directory across upgrades. The MSI writes the directory to the registry value `InstallLocation` under `Software\<upgrade code>` (`HKLM` per-machine, `HKCU` per-user; an upgrade searches both, `HKLM` first) and an upgrade that passes neither `INSTALLDIR` nor `APPLICATIONFOLDER` installs into it again (a first installation does not read it). A property on the command line wins over the remembered directory.
