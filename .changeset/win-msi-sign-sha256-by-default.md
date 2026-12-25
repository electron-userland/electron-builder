---
"app-builder-lib": patch
---

fix(win): an `.msi` holds a single signature, made with SHA-256 unless SHA-1 is the only algorithm in `signingHashAlgorithms` (`signingHashAlgorithms: ["sha1"]` gives a SHA-1 signature); executables are dual-signed with SHA-1 and SHA-256 by default. signtool timestamps an MSI signed with SHA-256 via RFC 3161 (`/tr rfc3161TimeStampServer /td sha256`), and a custom `win.sign` hook receives the algorithm of that single pass as `hash` (`"sha256"` unless SHA-1 is the only algorithm listed). An empty `signingHashAlgorithms` list fails with an `InvalidConfigurationError`.
