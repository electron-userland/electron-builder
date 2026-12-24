---
"app-builder-lib": patch
---

fix(linux): keep `/usr/bin/<executable>` and the AppArmor profile when an rpm package is upgraded. rpm runs the old version's after-remove script after the new version's after-install script, so every upgrade removed them. The default after-remove script now does nothing on an rpm upgrade, and the default after-install script also runs in `%posttrans`, which repairs the first upgrade from an already released version. Custom `afterInstall` / `afterRemove` scripts are not modified; the docs describe what they need. deb, pacman and the other fpm targets are unchanged
