---
"app-builder-lib": patch
"builder-util": patch
"builder-util-runtime": patch
"dmg-builder": patch
"electron-builder": patch
"electron-builder-squirrel-windows": patch
"electron-forge-maker-appimage": patch
"electron-forge-maker-nsis": patch
"electron-forge-maker-nsis-web": patch
"electron-forge-maker-snap": patch
"electron-publish": patch
---

fix: build errors and warnings end with a link to the v27 migration section that describes them: the errors for a packaged file or a copied symlink whose real path is outside the workspace or the output (`ERR_ELECTRON_BUILDER_FILE_OUTSIDE_WORKSPACE`, `ERR_ELECTRON_BUILDER_PATH_OUTSIDE_ROOT`) and the warning for a kept symlink, the error for a host program that is not found, the error for a base64 certificate value that is not standard base64 (which never shows the value), the error for a Windows `ia32` or Linux `armv7l` build with Electron 44 or later, and the error for a macOS `productName` / `executableName` that needs filename sanitization. The warning that the `afterSign` hook is skipped because nothing was signed is logged once per process, with its link. A macOS `.app` bundle name that is not in NFD form warns once; signing with the bundled default macOS entitlements, or a MAS app with `@electron/osx-sign`'s `default.mas.plist`, is logged once at info level; and the warning about libraries that fail library validation is logged once per list of libraries, with its link. The warning for a desktop-entry field code such as `%F` in `linux.executableArgs` says to remove it: the `.desktop` `Exec` key passes the opened files to the app as `%U`. The error for a Windows build that writes `app-update.yml` without a `publisherName` says, for `win.sign.publisherName: null`, to remove it so that electron-builder derives the publisherName from the code signing certificate (when electron-builder signs with a certificate it can read), or to set a distinguished name. A core24 build that leaves `snapcraft.core24.plugs` unset, unless `confinement` is `classic`, logs once, at info level, that the app is launched with `--no-sandbox` under snap confinement. Every published package's `exports` map includes `./package.json`, so `require("<package>/package.json")` resolves. A `pkg` build whose `mac.sign` names an identity other than `-`, with no `pkg.identity`, no `CSC_NAME` that names the same identity and no `CSC_LINK`, warns once that the installer is signed with `pkg.identity`, `CSC_NAME` or the installer identity electron-builder finds.
