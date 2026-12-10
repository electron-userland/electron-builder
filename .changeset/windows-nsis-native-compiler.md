---
"app-builder-lib": patch
---

fix(nsis): launch the bundled Windows `makensis.exe` of `toolsets.nsis: "1.2.1"` directly instead of through `makensis.cmd`. cross-spawn 7.1.0+ (the GHSA-ghv9-86vm-4v8m fix) doubles the quotes inside arguments passed to batch files, and makensis reads each doubled quote as a literal quote that also ends the quoted text, so quoted `-X` values with spaces (such as `-XOutFile` and `-XVIAddVersionKey`) were split and the build failed with `unterminated string parsing line at <command line>`. A `customNsisBinary` that ships a `makensis.cmd` still runs through it
