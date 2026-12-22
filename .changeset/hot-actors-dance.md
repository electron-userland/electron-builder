---
"electron-updater": major
---

feat(updater): add `verifyUpdateFile` to `AppUpdater`, and rename the NSIS Authenticode verification interface

`AppUpdater.verifyUpdateFile` lets an app run its own verification of an update file before that file is allowed to become installable. The default implementation is a stub that immediately succeeds. It runs on every path that can lead to an install — right after a fresh download (while the file sits under a temporary name: it gets its real name only after it passes), when an update downloaded by an earlier session is reused from the cache, and before an install-on-next-launch spawns the cached installer. On failure the file is deleted and an `ERR_UPDATER_INVALID_UPDATE_FILE` error is emitted. Assigning `null` restores the default.

The NSIS Authenticode verification interface returns a result object (electron-updater 6: `null` for success, a `string` for an error):

```ts
type VerifyUpdateFileResult = { response: "success" } | { response: "failure"; message: string }
```

BREAKING CHANGE: `NsisUpdater.verifyUpdateCodeSignature` is deprecated in favour of `verifyUpdateFileAuthenticodeSignature`, which differs in return type. `verifyUpdateCodeSignature` is a compatibility shim that translates in both directions, until electron-updater 8. See https://www.electron.build/docs/migration/v27-runtime-changes#verifyupdatecodesignature-renamed-to-verifyupdatefileauthenticodesignature

```ts
import { autoUpdater, NsisUpdater } from "electron-updater"
const updater = autoUpdater as NsisUpdater

// Before
updater.verifyUpdateCodeSignature = async (publisherNames, path) => (isValid ? null : "why it failed")

// After
updater.verifyUpdateFileAuthenticodeSignature = async (publisherNames, path) =>
  isValid ? { response: "success" } : { response: "failure", message: "why it failed" }
```

BREAKING CHANGE: the protected `NsisUpdater._verifyUpdateCodeSignature` member is renamed to `_verifyUpdateFileAuthenticodeSignature` and takes the new return type. A deprecated `_verifyUpdateCodeSignature` accessor forwards to it, so a subclass that **assigns** `this._verifyUpdateCodeSignature` keeps working; a subclass that **redeclares** it as a class field shadows the accessor and must be migrated.
