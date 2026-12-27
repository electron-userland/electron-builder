---
"app-builder-lib": major
---

fix(mac): keep `CFBundleName` and helper app bundle names consistent so Electron resolves helper apps on modern macOS

- The `.app` bundle and `CFBundleName` use the product name exactly as configured (not normalized to NFD); in a signed build the file and directory names inside the bundle, the helper bundles included, are renamed to NFD before signing, and name lookups on APFS and HFS+ treat both forms as the same name. An app that compares `readdir` results against NFC string literals should normalize both sides (e.g. `name.normalize("NFC")`).
- macOS builds require `productName` and `executableName` to be usable as a bundle name without any filename sanitization: a name that sanitization would alter (for example one containing `/`, `\`, `:`, `*`, control characters, or trailing dots/spaces) fails with a configuration error, so you can choose a valid name. See https://www.electron.build/docs/migration/v27-build-changes#macos-productname-and-executablename-are-validated-not-sanitized
