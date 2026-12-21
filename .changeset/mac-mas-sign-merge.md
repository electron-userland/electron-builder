---
"app-builder-lib": patch
---

fix(mac): building a `mas` or `mas-dev` target leaves `mac.sign` and `mas.sign` unchanged, so the macOS app built next to it is signed with the `mac` signing options, and a `mas` app built after a `mas-dev` one with the `mas` ones; the `mas` and `mas-dev` apps take `extendInfo` from the `mac` → `mas` (→ `masDev`) cascade, the macOS app from `mac.extendInfo`
