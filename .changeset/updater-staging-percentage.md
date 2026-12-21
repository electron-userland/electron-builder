---
"electron-updater": patch
---

fix(updater): a `stagingPercentage` string in an unsigned `latest*.yml` that is not a plain number, such as `"10%"`, rolls the update out to the percentage it starts with, with a warning, where it used to reach every user; a list or mapping in it now offers the update to every user with a warning, and every number, boolean or other string is read as before
