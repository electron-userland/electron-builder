---
"app-builder-lib": patch
---

fix(pkg): register bundle scripts by exact name (#10763). Before, every file in the pkg scripts directory whose name contained `preinstall` or `postinstall` was set as the component's `BundlePreInstallScriptPath` / `BundlePostInstallScriptPath`, so a script named exactly `postinstall` was registered both as the package script that `pkgbuild --scripts` runs and as the bundle script, and helpers such as `my-postinstall-helper` were run as the bundle script. After, only `preinstall.<ext>` / `postinstall.<ext>` are registered as bundle scripts, exactly named `preinstall` / `postinstall` run once as the package scripts, two bundle scripts for one phase fail the build, and a once-per-process warning names the files whose registration changed.
