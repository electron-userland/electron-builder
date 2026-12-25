---
"electron-updater": patch
---

fix: make multi-range differential downloads work on real servers. Three independent defects made `downloadUpdate` fall back to a full download with `Response ends without calling any handlers`:

- Bare LF line endings, which some CDNs use in `multipart/byteranges` answers: `DataSplitter` ends a header list at whichever of `\r\n\r\n` / `\n\n` comes first, and the `<EOL>--boundary` separator size follows the line ending the server uses.
- A header-list terminator split across two chunks: `DataSplitter` carries the last few bytes of an unfinished header list over and searches them together with the next chunk.
- The 10s watchdog armed when a batch response ends was never disarmed after that batch succeeded. With more than 1000 operations (several range requests) it failed the whole download whenever a later batch took longer than the grace period.
