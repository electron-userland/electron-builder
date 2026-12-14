---
"builder-util-runtime": minor
"electron-updater": minor
---

feat(updater): read the binary block map (v3, magic `EBB3`) that electron-builder 27 publishes (v26 backport of the reader from #10312 and #10485, with its later fixes #10513, #10515 and #10517 and the block map part of #10498). electron-updater 6 now tells the two `.blockmap` formats apart by their first bytes: against a cached v3 map, only the changed parts of the new map are fetched with Range requests (a plain GET of the whole map when that fails), and differential updates work between two v3 maps. On hosts that serve one range per request (GitHub, S3, Spaces) those requests run up to four at a time. When the old and new maps are in different formats, the update is downloaded in full once (logged as info, not as an error) and the new map is cached so the next update is differential again. electron-builder 26 keeps writing gzipped JSON maps, and they are requested and cached as before.

A block map of either format is now held to a size limit of 1/16 of the update's size, at least 8 MiB and at most 64 MiB: a gzipped JSON map that inflates past it, or a v3 map larger than it, is rejected before it is inflated or decoded in full, and the update is downloaded in full. A v3 map is also checked against the update's `size` and its own header and tables before its records are decoded. The boundary of a `multipart/byteranges` answer, for block maps and for installer downloads, is parsed in linear time.

`@noble/hashes` (a new dependency of `builder-util-runtime`) is loaded only when a Range-fetched v3 map is verified, not when electron-updater is imported.
