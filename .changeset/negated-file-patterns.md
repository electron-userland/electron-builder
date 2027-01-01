---
"app-builder-lib": patch
---

fix: apply negated file patterns with a leading `./`. Before, `"!./secrets/**"` in `files`, `extraResources` or `extraFiles` was ignored without a warning and the files were packaged, although `"./src/**"` and `"!secrets/**"` worked. After, a negated pattern is normalized in the same way as a positive one.
