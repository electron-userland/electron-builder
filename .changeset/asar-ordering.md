---
"app-builder-lib": major
---

fix(asar)!: `asar.ordering` is applied (electron-builder 26 validated it but never read it): the listed files are packed first, in the order of the file (the `@electron/asar` line syntax: an optional leading `/` or `<count>:` prefix, blank lines ignored; `\` separators also match on macOS and Linux), and everything else follows in its original order, with coverage logged. A build that applies an ordering file warns once, a missing ordering file fails the build with a configuration error naming the paths tried, and the archive layout changes once, so the first differential update after the upgrade downloads most of `app.asar`. See https://www.electron.build/docs/migration/v27-build-changes#asar-ordering-is-now-applied
