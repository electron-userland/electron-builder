---
"app-builder-lib": patch
"electron-builder": patch
---

fix(builder): a build that writes a `generic` feed with a query string in its `url` to `app-update.yml` warns once per feed, whether or not `migrate-schema` was run: the warning states the rule and the suggested fixes of the `migrate-schema` advisory, names the query parameters, never their values, and links https://www.electron.build/docs/migration/v27-runtime-changes#update-credentials-stay-on-the-feeds-origin
