---
"electron-updater": patch
---

fix(updater): electron-updater reads the `stagingPercentage` of an unsigned `latest*.yml` with `Number()`, and a string that `Number()` cannot read, such as `"10%"`, with `parseFloat`: the update rolls out to the percentage the string starts with, and a warning is logged. A value with no finite percentage in it, such as `"abc"`, a list or a mapping, offers the update to every user, with a warning
