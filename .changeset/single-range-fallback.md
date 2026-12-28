---
"electron-updater": patch
---

fix: when a server rejects multi-range requests (GitHub release assets answer 501, Google Cloud Storage 400, S3 the whole file with 200), the differential download retries with one range per request. Every range response must be a 206 for exactly the requested range: a host that ignores ranges fails on the first request, and the update falls back to a full download.
