---
"app-builder-lib": patch
---

fix(mac): `CSC_FOR_PULL_REQUEST` signs and notarizes the macOS app of a pull-request build only when it is `true`; an empty value or `1` leaves it unsigned, and the build warns once, with a link to the docs, when it skips signing for such a value
