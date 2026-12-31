---
"builder-util-runtime": patch
"electron-updater": patch
---

fix(runtime): cancelling a download aborts its HTTP request, so a cancelled update download (or blockmap download) stops transferring and writing to the download file
