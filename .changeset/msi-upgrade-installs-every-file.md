---
"app-builder-lib": patch
---

fix(msi): install every file on an upgrade. Windows Installer does not install a file whose installed version is higher and then removes it with the old version, so a file whose version went down, such as `dxil.dll` between Electron 41 and 42, was missing after an upgrade that reported success. The MSI now sets `REINSTALLMODE=amus` for an installation or upgrade; a `REINSTALLMODE` on the command line wins, and a repair keeps the defaults of Windows Installer
