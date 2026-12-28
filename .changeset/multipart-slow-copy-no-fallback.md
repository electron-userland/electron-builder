---
"electron-updater": patch
---

fix(updater): a multi-range differential download no longer falls back to a full download when copying unchanged data from the old installer takes more than 10 seconds after the server's answer ended; an answer that misses parts now falls back as soon as it has been read, instead of 10 seconds later
