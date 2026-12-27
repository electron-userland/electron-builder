---
"electron-updater": patch
---

fix: keep the cached blockmap consistent with the cached installer. A download round that does not produce a new blockmap (e.g. the differential download was skipped because the cached installer was evicted) removes the cached `current.blockmap`, so no stale blockmap stays next to the freshly cached file. Leftover pending blockmaps from previous update rounds are also cleared before a fresh download. sha512-mismatch logging distinguishes a differential download that failed against stale/corrupt cached inputs (including whether the old blockmap came from the local cache or the server) from a genuine checksum failure of a fully downloaded file.
