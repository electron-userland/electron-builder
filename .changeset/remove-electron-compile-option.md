---
"app-builder-lib": major
"electron-builder": major
---

feat!: the `electronCompile` option is removed: a configuration that sets it fails the build, and `electron-builder migrate-schema` removes it. Compile the app's sources with a bundler such as electron-vite, esbuild or webpack before packaging. See https://www.electron.build/docs/migration/v27-config-changes#electroncompile
