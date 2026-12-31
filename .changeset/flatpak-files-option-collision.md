---
"app-builder-lib": patch
---

fix(flatpak): `linux.files` does not change the flatpak `files` copy list: `FlatpakTarget` reads `flatpak.files` from the flatpak configuration only.
