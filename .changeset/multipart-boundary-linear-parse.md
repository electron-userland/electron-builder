---
"electron-updater": patch
---

fix(updater): a multi-range response of a differential download is accepted only when its `multipart/byteranges` Content-Type has a boundary of 1 to 70 characters (RFC 2046); any other is rejected, and the error quotes at most the first 200 characters of the Content-Type
