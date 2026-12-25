---
"app-builder-lib": patch
"builder-util": patch
---

fix: the `FPM_DEBUG`, `NPM_NO_BIN_LINKS` and `ELECTRON_BUILDER_REMOVE_STAGE_EVEN_IF_DEBUG` environment variables take effect when set to `true`, `1` or an empty value; builder-util exports `validateShellEmbeddable`
