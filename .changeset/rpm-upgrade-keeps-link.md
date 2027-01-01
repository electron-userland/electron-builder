---
"app-builder-lib": patch
---

fix(linux): keep `/usr/bin/<executable>` and the AppArmor profile when an rpm package is upgraded. rpm runs the old version's after-remove script after the new version's after-install script, so every upgrade removed them. The default after-remove script now does nothing on an rpm upgrade as long as the new version still ships the executable at the same path, and the default after-install script also runs in `%posttrans`, which repairs the first upgrade from an already released version. Custom `afterInstall` / `afterRemove` scripts are not modified; with a custom after-install script (`afterInstall`, or `--after-install` in `fpm`) nothing runs in `%posttrans`, so the first upgrade from an unfixed version still loses the link once. The docs describe what custom scripts need. deb, pacman and the other fpm targets are unchanged
