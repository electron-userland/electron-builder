---
"builder-util-runtime": patch
"electron-updater": patch
---

fix(updater): detect legacy hex `sha512` manifest values strictly and deprecate them for removal in electron-updater 8

The updater treats a manifest `sha512` value of exactly 128 hexadecimal characters as legacy hex and decodes any other value as base64, which is what electron-builder has emitted since 19.x (2017). The two forms cannot collide — base64-encoded sha512 is always 88 characters ending in `==` — and a wrong pick can only fail closed with a checksum mismatch.

Hex-encoded `sha512` values (from pre-19.x manifests or hand-rolled manifests built from raw `sha512sum` output) are accepted in electron-updater 7 but deprecated, and electron-updater 8 removes their support. Emit base64, e.g. `sha512sum file.ext | cut -d' ' -f1 | xxd -r -p | base64 -w0`.

SHA-256 (`sha2`) update checksums are unchanged here: electron-updater 7 accepts them, and their removal is planned for electron-updater 8.
