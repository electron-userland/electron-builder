---
"builder-util-runtime": patch
"electron-updater": patch
---

fix(updater): resume macOS full ZIP downloads on the next retry after an idle timeout. Connection resets and other network errors do not save a checkpoint. Full ZIP downloads eligible for resume must match the declared size even when the SHA-512 digest matches.
