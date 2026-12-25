---
"electron-updater": patch
---

perf(updater): fewer requests for differential downloads on single-range hosts. Copy gaps of 8 KiB to 128 KiB between changed ranges are downloaded through, smallest first, within 2% of the differential download size, and a server that rejects a multi-range request gets that single-range plan on the retry
