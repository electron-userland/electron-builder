---
"electron-builder-squirrel-windows": major
"app-builder-lib": major
---

feat(squirrel-windows)!: inline installer logic; remove electron-winstaller dependency and its vendored binaries

BREAKING: `squirrelWindows.customSquirrelVendorDir` is removed, and a config that sets it fails the build (`electron-builder migrate-schema` leaves it in place with a warning). A custom Squirrel vendor bundle is a `toolsets.squirrel` custom toolset (`{ url, checksum }`, or a `file://` directory) that contains an `electron-winstaller/vendor/` subtree, not the vendor directory itself. It gets `rcedit` and, for `msi: true`, WiX like the default bundle. See https://www.electron.build/docs/migration/v27-config-changes#squirrelwindowscustomsquirrelvendordir
