---
"app-builder-lib": patch
---

fix(nsis): `portable.unpackDirName: false` now unpacks the portable app into a directory unique to each launch, as documented. Before, `false` was treated like an unset option: every launch of a build shared one directory in `%TEMP%`, which a second launch deletes and unpacks again while the first one is still running. Leave the option unset to keep the shared directory
