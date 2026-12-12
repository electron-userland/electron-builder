---
"app-builder-lib": patch
"electron-publish": patch
---

fix(publish): a build that has a publish provider (`publish` at any level, a token such as `GH_TOKEN`, or a snap target, which publishes to the Snap Store by default) but no publish policy warns once, at build start, when it runs for a CI tag, as an npm script named `release`, or on CI with a GitHub or Bitbucket provider, and the warning names `--publish` and the `publish` option of `build()`; a `publish` provider named like a policy (`always`, `onTag`, `onTagOrDraft`, `never`) fails the build with an error that points to `--publish`; `PUBLISH_FOR_PULL_REQUEST` publishes a pull-request build only when it is `true`, and the messages of a pull-request build say that `PUBLISH_FOR_PULL_REQUEST=true` publishes it and `CSC_FOR_PULL_REQUEST=true` signs its macOS app, each with your credentials; publishing to GitHub warns when an empty `tagNamePrefix` tags a release without the `v` that the CI tag or the releases of the repository carry; and the build warns when a target-level `publish` or a first provider with `publishAutoUpdate: false` decides the `app-update.yml` feed.
