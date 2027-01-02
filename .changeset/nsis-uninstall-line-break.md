---
"app-builder-lib": patch
---

fix(nsis): show a line break instead of a literal `\n` when the assisted uninstaller asks whether to remove the per-machine or the per-user installation. Before, the translations were unquoted YAML, so 19 languages showed the characters `\n` (`/n` in Danish) in the window.
