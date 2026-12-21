---
"app-builder-lib": patch
---

fix(nsis): launch the bundled Windows `makensis.exe` directly, not through `makensis.cmd`: cross-spawn 7.1.0+ doubles the quotes inside arguments passed to batch files, and makensis reads each doubled quote as a literal quote that also ends the quoted text, which splits quoted `-X` values with spaces (such as `-XOutFile` and `-XVIAddVersionKey`) and fails the build with `unterminated string parsing line at <command line>`. A custom `toolsets.nsis` bundle that ships a `makensis.cmd` runs through it
