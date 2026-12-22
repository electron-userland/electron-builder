---
"electron-builder": major
"app-builder-lib": major
"builder-util-runtime": major
"electron-publish": major
"electron-builder-squirrel-windows": major
---

chore(refactor)!: remove what electron-builder 26 deprecated: `snap` (→ `snapcraft`, with an explicit `base`), the GitHub publish option `vPrefixedTagName` (→ `tagNamePrefix`; GitLab keeps it), the `CI_BUILD_TAG` environment variable (→ `CI_COMMIT_TAG`) and EJS tags such as `<%= name %>` in Linux maintainer-script templates (→ `${name}`). A configuration, environment variable or template that uses one of them fails the build, naming its replacement, and so do `build.helper-bundle-id` (→ `mac.helperBundleId`), `squirrelWindows.noMsi` (→ `squirrelWindows.msi`, inverted), `npmSkipBuildFromSource`, `directories` at the root of package.json, `extraMetadata.build` / `extraMetadata.directories` and the `devMetadata` / `extraMetadata` options of `build()`. `appImage.systemIntegration`, which has no replacement, fails the build too. `electron-builder migrate-schema` rewrites the configuration keys. `app-builder-lib` and `electron-builder` do not export the `SnapOptions` type. See https://www.electron.build/docs/migration/v27-config-changes#snap-snapcraft, https://www.electron.build/docs/migration/v27-developer-changes#linux-maintainer-script-ejs-template-syntax and https://www.electron.build/docs/migration/v27-breaking-changes
