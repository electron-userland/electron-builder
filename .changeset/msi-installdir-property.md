---
"app-builder-lib": patch
---

fix(msi): make the documented `INSTALLDIR` property set the install directory. Before, `msiexec /i app.msi INSTALLDIR="C:\path"` was ignored: the template only had the directory `APPLICATIONFOLDER`, so only `APPLICATIONFOLDER="C:\path"` worked, and it was not a secure property, so Windows Installer dropped it when a standard user started an elevated installation. After, `INSTALLDIR` sets the install directory, `APPLICATIONFOLDER` keeps working, and both are secure properties. The directory is still not remembered on an upgrade; pass the property again.
