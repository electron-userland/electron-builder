---
"app-builder-lib": patch
---

docs(msi): the `msiProjectCreated` hook receives the path of the generated `.wxs` project file, not of its directory, and the target that wraps the NSIS installer is named `msiWrapped`, not `msi-wrapped`
