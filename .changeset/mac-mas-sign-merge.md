---
"app-builder-lib": patch
---

fix(mac): building a `mas` or `mas-dev` target leaves `mac.sign` and `mas.sign` unchanged, so the macOS app built next to it is signed with the `mac` signing options, and a `mas` app built after a `mas-dev` one with the `mas` ones; a custom signing function in `mac`, `mas` or `masDev` replaces the `sign` before it and is replaced by a `sign` after it, instead of being merged into or dropped (with a one-time warning); the `mas` and `mas-dev` apps take `extendInfo`, `minimumSystemVersion`, `category` and `darkModeSupport` from the `mac` → `mas` (→ `masDev`) cascade (with a one-time warning), the macOS app from `mac`
