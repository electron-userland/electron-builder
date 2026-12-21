---
"app-builder-lib": major
---

fix(linux): the default pacman `depends` list has no `http-parser`, which is AUR-only and not a runtime dependency of Electron apps (#9429); every entry of the default list resolves from the official Arch repositories (`libappindicator-gtk3` through the `provides` of `libappindicator` in `extra`).

feat(linux): support the `"default"` keyword in `depends` for the fpm targets (`deb`, `rpm`, `pacman`), mirroring the snap target's `plugs`/`stagePackages`/`buildPackages` convention. `"default"` expands in place to the target's default depends list, so extras can be appended without repeating the defaults — e.g. `["default", "http-parser"]` restores `http-parser` on top of the defaults. The final list is deduplicated.

See https://www.electron.build/docs/migration/v27-runtime-changes#pacman-default-dependencies-changed
