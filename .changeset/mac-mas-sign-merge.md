---
"app-builder-lib": patch
---

fix(mac): building a `mas` or `mas-dev` target leaves `mac.sign` and `mas.sign` unchanged, so the macOS app built next to it is signed with the `mac` signing options, and a `mas` app built after a `mas-dev` one with the `mas` ones; a custom signer (a function or a module path) in `mac`, `mas` or `masDev` replaces the `sign` before it, is replaced by a `sign` after it and gets no options from a `sign` object, with a one-time warning when a `sign` object comes before or after it; the `mas` and `mas-dev` apps take `extendInfo`, `minimumSystemVersion`, `category` and `darkModeSupport` from the `mac` → `mas` (→ `masDev`) cascade, with a one-time warning when the cascade gives them an `Info.plist` other than the one electron-builder 26 wrote, and the macOS app takes them from `mac`
