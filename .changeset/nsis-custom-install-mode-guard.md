---
"app-builder-lib": patch
---

fix(nsis): the `!ifmacrodef` guard in `multiUserUi.nsh` names the `customInstallMode` macro with its documented casing. NSIS compares macro names without regard to case, so a custom NSIS script that defines `customInstallMode` (or `customInstallmode`) needs no change.
