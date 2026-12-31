---
"electron-builder-squirrel-windows": patch
---

fix(squirrel): publish the `.nupkg` files under the names Squirrel.Windows writes when `squirrelWindows.useAppIdAsId` is set. Before, the full and delta packages were looked up by the app name while Squirrel.Windows named them after the `appId`, so publishing failed with `ENOENT`
