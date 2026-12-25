---
"app-builder-lib": minor
---

feat(blockmap): with `nsis.differentialPackage: "store-asar"`, the stored `resources/app.asar` region of the package and the signed installer gets its own content-defined blocks: 4/8/16 KiB in the JSON block map (`blockmap: "v2"`), 512 B / 1 KiB / 2 KiB in the binary one (`"v3"`). When the asar bytes cannot be located in the package, the build logs a warning and chunks it with the default blocks.
