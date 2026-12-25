---
"electron-updater": patch
---

fix(updater): electron-updater reads `stagingPercentage` from `latest*.yml` with `Number()`, so a fraction such as `12.5` is kept, and a string that `Number()` cannot read, such as `"10%"`, with `parseFloat`: the update rolls out to the percentage the string starts with, and a warning is logged. A value with no finite percentage in it, such as `"abc"`, a list or a mapping, offers the update to every user, with a warning
