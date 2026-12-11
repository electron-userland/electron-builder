---
"electron-publish": major
"app-builder-lib": major
---

fix(publish)!: a GitHub `tagNamePrefix: ""` is used as written: releases are tagged `1.2.3`, and the default package URL of an `nsis-web` installer points at that tag (electron-builder 26 ignored an empty prefix and tagged `v1.2.3` unless `vPrefixedTagName` was `false`). `GithubOptions.vPrefixedTagName` is removed and a GitHub publish entry that still sets it fails the build: set `tagNamePrefix` (default `"v"`); GitLab's `vPrefixedTagName` is unchanged. `electron-builder migrate-schema` rewrites `vPrefixedTagName` and leaves a GitHub `tagNamePrefix: ""` as it is, with an advisory to set `tagNamePrefix: "v"` to keep `v`-prefixed tags. See https://www.electron.build/docs/migration/v27-config-changes#githuboptions-gitlaboptions-vprefixedtagname
