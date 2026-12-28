---
"app-builder-lib": patch
---

fix(blockmap): check the app's electron-updater against the `electronUpdaterCompatibility` of every platform the build targets: the build fails unless each of these ranges includes it (e.g. with `win.electronUpdaterCompatibility: ">=6"`, a macOS build with the default `>=7` fails for an app on electron-updater 6). Where the build writes binary block maps (an NSIS installer, a macOS zip target), electron-updater 7.0.0-alpha.0 to 7.0.0-alpha.12, which cannot read them, fail the build; an electron-updater bundled from `devDependencies`, or from the development package.json of a two package.json project, is checked like one in `dependencies`. The `publish` and `verify` commands, which write no update files, do not check it against `electronUpdaterCompatibility`. An NSIS installer with a JSON (`"v2"`) block map does not read the asar and 7z archive headers, which only the binary (`"v3"`) map uses.
