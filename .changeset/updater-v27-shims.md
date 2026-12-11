---
"electron-updater": patch
---

fix(updater): the `downloadUpdate()` result read as the electron-updater 6 array (`files[0]`, `files[1]` or array destructuring) returns `updateFile` and `packageFile` in that order and logs a warning once per updater instance, until v28. The deprecated `NsisUpdater.verifyUpdateCodeSignature` and the protected `_verifyUpdateCodeSignature` keep the electron-updater 6 contract until v28: a function assigned to either may resolve `null` (the file is verified), a failure message (any string, the empty one included) or a `VerifyUpdateFileResult`, and reading `_verifyUpdateCodeSignature` returns a function that resolves `null` or the failure message. A subclass that redeclares `_verifyUpdateCodeSignature` as a class field, which is not called, gets a warning once per updater instance.
