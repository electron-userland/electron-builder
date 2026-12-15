---
"app-builder-lib": patch
---

fix: a dependency name in a package.json that is not one folder name or `@scope/name` (an empty, `.` or `..` segment, an `@` other than the one that starts the scope, a backslash, a colon or a NUL character) fails the build, naming the key and where it was found, whichever search directory or collector would run next; each key the collection keeps is checked as it is listed: as `npm list` reports it for npm, yarn and yarn berry, as `pnpm list` reports it, and as the pnpm collector or the node_modules traversal reads it from a package.json; each dependency is copied to a folder inside the `node_modules` of the package that depends on it, and a file whose path in app.asar leads outside the archive is refused before anything is written
