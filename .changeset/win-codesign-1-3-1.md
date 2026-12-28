---
"app-builder-lib": patch
---

fix(win): the macOS `osslsigncode` of the winCodeSign toolset (1.3.1 and later) ships its own OpenSSL, so signing Windows artifacts on macOS needs no Homebrew `openssl@3`, and PKCS#11 signing needs no libp11 or `OPENSSL_MODULES`.
