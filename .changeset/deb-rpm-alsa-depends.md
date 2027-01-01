---
"app-builder-lib": patch
---

fix(linux): add ALSA to the default `deb` (`libasound2t64 | libasound2`) and `rpm` (`(alsa-lib or libasound2)`) dependencies, so the app starts on systems without ALSA installed
