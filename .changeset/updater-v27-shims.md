---
"electron-updater": patch
---

fix(updater): the deprecated `NsisUpdater.verifyUpdateCodeSignature` and the protected `_verifyUpdateCodeSignature` keep the electron-updater 6 contract until electron-updater 8: a function assigned to either may resolve `null` (the file is verified), a failure message (any string, the empty one included) or a `VerifyUpdateFileResult`, and reading `_verifyUpdateCodeSignature` returns a function that resolves `null` or the failure message, with a warning once per updater instance. A subclass that redeclares `_verifyUpdateCodeSignature` as a class field, which is not called, gets a warning once per updater instance. A function assigned to either name that resolves `{ response: "success" }` after the function read from one of them resolved a failure message rejects the update.
