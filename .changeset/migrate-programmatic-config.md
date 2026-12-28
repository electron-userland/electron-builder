---
"electron-builder": minor
---

feat(cli): `migrate-schema` rewrites programmatic JS/TS configs

`electron-builder migrate-schema` rewrites programmatic configs (`.js`/`.cjs`/`.mjs`/`.ts`) in place: the exported config object and the `config` of each `build()` call. It uses an AST-located text codemod that applies the v26→v27 transforms of static configs and keeps comments, imports, functions and formatting. It needs the TypeScript 5 or 6 compiler API (`typescript` 5.x/6.x, or `@typescript/typescript6` next to TypeScript 7, in the project or where electron-builder is installed). It prints the manual steps when that API is missing or when no config reduces to an object literal (a function body that builds it, a spread or computed key at its top level).
