---
"builder-util": patch
"app-builder-lib": patch
---

fix(builder-util)!: programs started through builder-util's `exec` / `spawn` (`doSpawn`, `spawnAndWrite`, `spawnAndWriteWithOutput`) or a packager's `vm` without an `env` get the build's environment without the variables whose names contain `KEY`, `TOKEN`, `SECRET`, `PASS`, `CREDENTIAL`, `CSC` or `AUTH` (ignoring case) on every platform, Windows included; on Windows, the first such program logs the names of the variables left out, never their values, with a link to https://www.electron.build/docs/migration/v27-developer-changes#child-processes-get-no-credential-variables. A hook or plugin whose program reads a credential from the environment passes it in `env`: with builder-util's `exec` / `spawn`, that `env` is the program's whole environment (`{ ...process.env, NAME: value }`), and `packager.vm` adds it to the environment without credential variables. The environment of each program electron-builder starts is listed at https://www.electron.build/docs/environment-variables#programs-electron-builder-starts.
